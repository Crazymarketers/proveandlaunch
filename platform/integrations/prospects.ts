/**
 * Prospect data for feature code: company and contact search, enrichment and phone reveals. Every call is
 * cache-first (the normalised store, then the business's routed providers), billed on the credit ledger and logged,
 * and returns ProveAndLaunch's own models, never a provider's. The only path from feature code to a data provider.
 */
import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Queryable } from "@/shared/db/client";
import { INDUSTRIES, SIGNALS, SIZE_BANDS, ProviderUnavailable, isSignalSearch, type CompanyFilters, type CompanyHit, type ContactHit, type EnrichedContact, type ProspectAdapter } from "./contract";
import { mockProspects } from "./adapters/mock-prospects";
import { COST } from "./routing";
import { CREDIT_CENTS, liveAdapter } from "./live";
import type { CompanyHint, ContactWho, DataProvider, ResearchAsk, ResearchItem } from "./ports";
import { ProviderError, asPlatform, runProviderJob, type CallCtx } from "./runtime";
import { termsFor } from "./terms";
import { hitOf, normaliseCompanies, normaliseContact, type Contact } from "./models";
import { findStored, storeRecord } from "./store";
import { recordLookup } from "./ledger";
import { servesTenant } from "./catalog";
import { planSearches, rankCompanies, type BuyerProfile } from "./profile-search";
import { parseRoute } from "./call";

export { ProviderUnavailable, isSignalSearch } from "./contract";
/** The data contract's shapes, re-exported for callers of this module. */
export type { CompanyFilters, CompanyHit, ContactHit, EnrichedContact } from "./contract";

/**
 * The prospect functions other modules call: findCompanies, findContacts and enrichContact. They pick the data source
 * from the business's routing, check our store first where the provider's terms allow, run live calls as jobs
 * (retries, rate limit, timeout, breaker), fall back down the route and then to stored data, and log every call.
 * Every result says where it came from (source, retrieved, verified) so the caller can store that; it never names
 * the provider in anything a business sees.
 */

let adapter: ProspectAdapter = mockProspects;
/** For tests: swap the demo adapter behind the contract. */
export function setProspectAdapter(a?: ProspectAdapter) { adapter = a ?? mockProspects; }

const Text = (max: number) => z.string().trim().max(max, "That’s too long.");
/** Validates prospect search filters. */
export const Filters = z.object({
  industry: z.enum(INDUSTRIES, { message: "Pick an industry from the list." }),
  location: Text(80).optional(),
  size: z.enum(SIZE_BANDS).optional(),
  keywords: Text(120).optional(),
  signals: z.array(z.enum(SIGNALS)).max(SIGNALS.length).optional(),
  hiringFor: z.array(Text(80).pipe(z.string().min(1, "Name the role."))).max(5, "Up to five roles.").optional(),
  technologies: z.array(Text(80).pipe(z.string().min(1, "Name the technology."))).max(5, "Up to five technologies.").optional(),
  postedWithinDays: z.number().int().min(1).max(90).optional(),
  excludeRefs: z.array(z.string().trim().min(1).max(200)).max(1000).optional(),
}).strict();
const Ref = z.string().trim().min(1).max(200);

/** Where a record came from: stored with it so we can honour opt-outs, deletion and each provider's terms. */
export type Provenance = { source: string; retrievedAt: string };
/** A result with where and when it came from. */
export type Sourced<T> = T & Provenance;

/** How long the business may reuse contact details from this source before they are checked again. */
export const contactReuseDays = (source: string) => termsFor(source).contactReuseDays;

// ---------- Routing ----------

type Cap = "sig" | "con";
async function route(q: Queryable, cap: Cap): Promise<string> {
  return (await q.query<{ c: string | null }>("select integrations.route_for($1) c", [cap])).rows[0]?.c ?? "";
}
/** "Apollo → Lusha" → the live adapters in that order. Empty means demo data. */
async function liveChain(q: Queryable): Promise<{ key: string; a: DataProvider & { source: string } }[]> {
  const keys = (await route(q, "con")).split("→").map((s) => s.replace(/ only$/, "").trim()).filter(Boolean);
  return allowed(q, keys.flatMap((key) => { const a = liveAdapter(key); return a ? [{ key, a: Object.assign(Object.create(a), { source: key.toLowerCase() }) }] : []; }));
}
/** The signals route ("TheirStack", "TheirStack + Trigify", "Off") → the live adapters in order. */
async function signalChain(q: Queryable): Promise<{ key: string; a: DataProvider & { source: string } }[]> {
  return parseRoute(await route(q, "sig")).flatMap((key) => { const a = liveAdapter(key); return a ? [{ key, a: Object.assign(Object.create(a), { source: key.toLowerCase() }) }] : []; });
}
/** Providers this business may use: some are limited to named businesses (catalog tenantsEnv). */
async function allowed<T extends { key: string }>(q: Queryable, chain: T[]): Promise<T[]> {
  if (!chain.length) return chain;
  const t = (await q.query<{ t: string | null }>("select app.current_tenant() t")).rows[0]?.t ?? null;
  return chain.filter((c) => servesTenant(c.key, t));
}
async function caller(q: Queryable): Promise<CallCtx & { tenantId: string }> {
  const r = (await q.query<{ t: string | null; u: string | null }>("select app.current_tenant() t, app.current_user_id() u")).rows[0];
  if (!r?.t) throw new Error("Prospect calls need a business context");
  return { tenantId: r.t, userId: r.u };
}

// ---------- Demo data (no live provider switched on) ----------

async function costCents(q: Queryable, cap: Cap): Promise<number> { return Math.round((COST[await route(q, cap)] ?? 0) * 100); }
const record = (q: Queryable, cap: Cap, operation: string, credits: number, cents: number, result: "ok" | "error") =>
  q.query("select integrations.record_call($1, $2, $3, $4, $5)", [cap, operation, credits, cents, result]);
async function demo<T>(q: Queryable, cap: Cap, operation: string, fn: () => Promise<T>, credits: (r: T) => number): Promise<T> {
  const cents = await costCents(q, cap);
  let out: T;
  try {
    out = await fn();
  } catch (e) {
    await record(q, cap, operation, 0, 0, "error");
    throw e instanceof ProviderUnavailable ? e : new ProviderUnavailable(operation);
  }
  const c = credits(out);
  await record(q, cap, operation, c, c > 0 ? cents : 0, "ok");
  return out;
}
const stamp = <T extends object>(rows: T[], source: string, at = new Date().toISOString()): Sourced<T>[] => rows.map((r) => ({ ...r, source, retrievedAt: at }));

// ---------- Search cache (per business, never shared) ----------

const keyOf = (f: unknown) => createHash("sha256").update(JSON.stringify(f)).digest("hex");
async function cached(tenantId: string, op: string, hash: string, maxAgeDays: number | null) {
  return asPlatform(async (q) => (await q.query<{ provider_key: string; result: CompanyHit[]; retrieved_at: Date }>(
    `select provider_key, result, retrieved_at from integrations.query_cache where tenant_id = $1 and operation = $2 and key_hash = $3
     and ($4::int is null or retrieved_at > now() - make_interval(days => $4))`, [tenantId, op, hash, maxAgeDays])).rows[0] ?? null);
}
async function logCached(ctx: CallCtx, key: string, operation: string) {
  await asPlatform((q) => q.query(`insert into integrations.provider_calls(tenant_id, user_id, provider_id, operation, result, duration_ms)
    select $1, $2, id, $4, 'cached', 0 from integrations.providers where key = $3`, [ctx.tenantId, ctx.userId, key, operation]));
}

// ---------- The contract ----------

/**
 * Company search. Searches by buying signal (hiring for a role, a technology, new job postings) go to the signals route;
 * the rest go to the contact-data route, then the signals route if those fail. `fresh` skips reading the search cache
 * (a saved search refreshing on its schedule); its answer is still cached for the business.
 */
export async function findCompanies(q: Queryable, filters: CompanyFilters, opts: { fresh?: boolean } = {}): Promise<Sourced<CompanyHit>[]> {
  const f = Filters.parse(filters);
  const signalSearch = isSignalSearch(f);
  const sig = await allowed(q, await signalChain(q));
  const chain = signalSearch ? sig : [...(await liveChain(q)), ...sig.filter((s) => !s.key.startsWith("Apollo"))];
  if (!chain.length) return stamp(await demo(q, "sig", "search", () => adapter.findCompanies(f), () => 0), "demo");
  const ctx = await caller(q);
  const hash = keyOf(f);
  const hit = await cached(ctx.tenantId, "search", hash, null);
  if (hit && !opts.fresh && termsFor(hit.provider_key).cacheAllowed && +hit.retrieved_at > Date.now() - termsFor(hit.provider_key).searchReuseDays * 86400000) {
    await logCached(ctx, chain[0].key, "search");
    return stamp(hit.result, hit.provider_key, hit.retrieved_at.toISOString());
  }
  for (const { key, a } of chain) {
    try {
      const m = await runProviderJob(key, ctx, "search", { ...f, excludeRefs: f.excludeRefs ? f.excludeRefs.length : undefined }, (signal) => a.findCompanies(f, { signal }), (x) => ({ credits: 0, costCents: x.units * (CREDIT_CENTS[key] ?? 0) }));
      const companies = normaliseCompanies(m.value, a.source);
      for (const c of companies) await storeRecord(q, "company", c);
      const cost = m.units * (CREDIT_CENTS[key] ?? 0);
      if (cost > 0) await recordLookup(q, { operation: "search", subjectRef: hash.slice(0, 32), providerKey: key, servedFrom: "provider", costCents: cost, creditsCharged: 0 });
      const r = { hits: companies.map(hitOf) };
      let at = new Date();
      if (termsFor(a.source).cacheAllowed && !f.excludeRefs?.length)
        at = await asPlatform(async (pq) => (await pq.query<{ at: Date }>(`insert into integrations.query_cache(tenant_id, operation, key_hash, provider_key, result) values ($1,'search',$2,$3,$4)
          on conflict (tenant_id, operation, key_hash) do update set provider_key = excluded.provider_key, result = excluded.result, retrieved_at = now() returning retrieved_at at`,
          [ctx.tenantId, hash, a.source, JSON.stringify(r.hits)])).rows[0].at);
      return stamp(r.hits, a.source, at.toISOString());
    } catch (e) { if (!(e instanceof ProviderError)) throw e; }
  }
  // Every provider failed: the business's own earlier results are better than nothing, if the terms let us keep them.
  if (hit && termsFor(hit.provider_key).cacheAllowed) return stamp(hit.result, hit.provider_key, hit.retrieved_at.toISOString());
  throw new ProviderUnavailable("search");
}

/** People at a company from the first live provider that answers (demo data when none is switched on). Contact details stay masked. */
export async function findContacts(q: Queryable, companyRef: string): Promise<Sourced<ContactHit>[]> {
  const ref = Ref.parse(companyRef);
  const chain = await liveChain(q);
  if (!chain.length || /^mk-/.test(ref)) return stamp(await demo(q, "con", "people", () => adapter.findContacts(ref), () => 0), "demo");
  const ctx = await caller(q);
  for (const { key, a } of chain) {
    try {
      const r = await runProviderJob(key, ctx, "people", { companyRef: ref }, (signal) => a.findContacts(ref, { signal }), (x) => ({ credits: 0, costCents: x.units * (CREDIT_CENTS[key] ?? 0) }));
      return stamp(r.value, a.source);
    } catch (e) { if (!(e instanceof ProviderError)) throw e; }
  }
  throw new ProviderUnavailable("people"); // the caller keeps showing the people it already has
}

/** A revealed contact with provenance and when it was verified. */
export type Enriched = EnrichedContact & Provenance & { verifiedAt: string | null; name?: string | null };
/** Who a contact lookup is for, re-exported for callers. */
export type { ContactWho } from "./ports";

/** One provider call made for a lookup: written to the lookup ledger once the final answer (and charge) is known. */
type Attempt = { key: string; costCents: number; served: Enriched | null };

/**
 * Reveals one person's contact details. `credits` is the price of a lookup, charged only when something verified came back.
 * `charge` lets the caller say what the business is finally charged (it may hide a suppressed or opted-out person and
 * charge nothing), so the lookup ledger always matches billing.
 *
 * Providers are tried in the business's route order ("Apollo → Lusha"). The next one is tried when a provider fails,
 * is paused or has its breaker open, and also when it answers without a verified email (the gap fallback). `who` lets a
 * provider that can't read the first provider's id find the person (name and company, LinkedIn URL, email); hints the
 * first provider returns (company domain, LinkedIn URL, an unverified email) are added to it. The best answer wins:
 * a verified email, else any email, with a phone from whichever provider had one. The business is charged once.
 */
export async function enrichContact(q: Queryable, contactRef: string, opts: { credits: number; charge?: (r: Enriched) => Promise<number>; who?: ContactWho }): Promise<Enriched | null> {
  const ref = Ref.parse(contactRef);
  const charged = async (r: Enriched | null) => (!r ? 0 : opts.charge ? opts.charge(r) : r.verified ? opts.credits : 0);
  const chain = await liveChain(q);
  const now = new Date().toISOString();
  if (!chain.length || /^mk-/.test(ref)) {
    const r = await demo(q, "con", "lookup", () => adapter.enrichContact(ref), (x) => (x?.verified ? opts.credits : 0));
    const out: Enriched | null = r && { ...r, source: "demo", retrievedAt: now, verifiedAt: r.verified ? now : null };
    if (out?.verified) await recordLookup(q, { operation: "lookup", subjectRef: ref, providerKey: "demo", servedFrom: "mock", costCents: await costCents(q, "con"), creditsCharged: await charged(out) });
    return out;
  }
  const ctx = await caller(q);
  // Our store first (Rule 3): a record with an email within its source's freshness window is reused, at the same credit
  // price. One with only a phone isn't enough for an email lookup, so the providers are asked again.
  const fromStore = async (maxAgeDays: number | null): Promise<Enriched | null> => {
    const s = (await findStored(q, "contact", ref, maxAgeDays, (r) => !!(r as Contact).email)) as Contact | null;
    if (!s || !(maxAgeDays === null ? s.email || s.phone : s.email)) return null;
    if (maxAgeDays !== null && +new Date(s.retrievedAt) < Date.now() - termsFor(s.source).contactReuseDays * 86400000) return null;
    const verified = !!s.lastVerifiedAt && !!s.email;
    const out: Enriched = { ref, email: s.email, phone: s.phone, verified, name: s.name || null, source: s.source, retrievedAt: s.retrievedAt, verifiedAt: s.lastVerifiedAt };
    await recordLookup(q, { operation: "lookup", subjectRef: ref, providerKey: s.source, servedFrom: "store", costCents: 0, creditsCharged: await charged(out) });
    return out;
  };
  const fresh = await fromStore(Math.max(...chain.map(({ a }) => termsFor(a.source).contactReuseDays), 0));
  if (fresh) return fresh;

  const who: ContactWho = { ...(opts.who ?? {}) };
  const attempts: Attempt[] = [];
  let best: Enriched | null = null;
  let bestKey = "";
  for (const { key, a } of chain) {
    try {
      const r = await runProviderJob(key, ctx, "lookup", { contactRef: ref }, (signal) => a.enrichContact(ref, { signal }, who),
        (x) => ({ credits: x.value?.verified ? opts.credits : 0, costCents: x.units * (CREDIT_CENTS[key] ?? 0) }));
      const h = r.value;
      let rec: Contact | null = null;
      if (h) try { rec = normaliseContact({ ref, name: h.name ?? "Name hidden", email: h.email, phone: h.phone }, a.source, { retrievedAt: now, lastVerifiedAt: h.verified ? now : null }); } catch { /* unusable: not stored */ }
      if (rec) await storeRecord(q, "contact", rec);
      const out: Enriched | null = h && { ref, email: rec ? rec.email : null, phone: rec ? rec.phone : null, verified: h.verified && !!rec?.email, name: h.name, source: a.source, retrievedAt: now, verifiedAt: h.verified && rec?.email ? now : null };
      attempts.push({ key, costCents: r.units * (CREDIT_CENTS[key] ?? 0), served: out });
      if (out) {
        const prev = best as Enriched | null;
        const takeEmail: boolean = !prev || (!prev.email && !!out.email) || (!prev.verified && out.verified);
        best = takeEmail || !prev
          ? { ...out, phone: out.phone ?? prev?.phone ?? null, name: out.name ?? prev?.name ?? null }
          : { ...prev, phone: prev.phone ?? out.phone, name: prev.name ?? out.name };
        if (takeEmail) bestKey = key;
        // Hints for the next provider. Never shown to anyone; only what the business or this provider already had.
        who.companyDomain ??= h?.companyDomain ?? null;
        who.linkedinUrl ??= h?.linkedinUrl ?? null;
        // A provider's full name beats a shortened one from a people search ("Maria Lo***z").
        if (h?.name && !/\*/.test(h.name) && (!who.name || /\*/.test(who.name))) who.name = h.name;
        if (!who.email && out.email) who.email = out.email;
      }
      if ((best as Enriched | null)?.verified) break;
    } catch (e) { if (!(e instanceof ProviderError)) throw e; }
  }
  if (attempts.length) {
    // One ledger row per provider call that cost us something; the business's credits go on the row that answered.
    const credits = await charged(best);
    for (const t of attempts) {
      const mine = t.key === bestKey && !!best;
      if (t.costCents > 0 || (mine && credits > 0))
        await recordLookup(q, { operation: "lookup", subjectRef: ref, providerKey: t.key, servedFrom: "provider", costCents: t.costCents, creditsCharged: mine ? credits : 0 });
    }
    return best;
  }
  // Every provider failed: the business's own stored record, whatever its age, with its real last-verified date.
  const stale = await fromStore(null);
  if (stale) return stale;
  throw new ProviderUnavailable("lookup");
}

/** A revealed phone (with its do-not-call flag), or pending while the provider works. */
export type RevealedPhone = ({ phone: string; dnc: boolean } & Provenance) | { pending: true };

/**
 * Reveals one person's phone number: its own action with its own price (price-book "phone_lookup"), charged only when a
 * usable number comes back. Default: a number on a do-not-call list costs nothing. Providers that offer a phone reveal
 * are tried in route order; the next one is tried when one fails, is paused, has its breaker open, or has no number.
 * A provider that sends numbers later answers { pending }: its queued poll finishes the job, and if that poll finds
 * nothing it calls this again with `after` set to that provider so the rest of the route is tried.
 */
export async function revealPhone(q: Queryable, contactRef: string, opts: { credits: number; who?: ContactWho; charge?: (r: { phone: string; dnc: boolean }) => Promise<number>; after?: string }): Promise<RevealedPhone | null> {
  const ref = Ref.parse(contactRef);
  const charged = async (r: { phone: string; dnc: boolean }) => (opts.charge ? opts.charge(r) : opts.credits);
  const now = new Date().toISOString();
  let chain = (await liveChain(q)).filter(({ a }) => typeof a.revealPhone === "function");
  if (opts.after) { const i = chain.findIndex((c) => c.key === opts.after); chain = i < 0 ? chain : chain.slice(i + 1); }
  if ((!chain.length && !opts.after) || /^mk-/.test(ref)) {
    const r = await demo(q, "con", "phone", () => adapter.enrichContact(ref), (x) => (x?.phone ? opts.credits : 0));
    if (!r?.phone) return null;
    const out = { phone: r.phone, dnc: false };
    await recordLookup(q, { operation: "phone", subjectRef: ref, providerKey: "demo", servedFrom: "mock", costCents: await costCents(q, "con"), creditsCharged: await charged(out) });
    return { ...out, source: "demo", retrievedAt: now };
  }
  const ctx = await caller(q);
  let answered = false;
  for (const { key, a } of chain) {
    try {
      const r = await runProviderJob(key, ctx, "phone", { contactRef: ref }, (signal) => a.revealPhone!(ref, { signal }, opts.who),
        (x) => ({ credits: x.value && "phone" in x.value ? opts.credits : 0, costCents: x.units * (CREDIT_CENTS[key] ?? 0) }));
      answered = true;
      const cost = r.units * (CREDIT_CENTS[key] ?? 0);
      const v = r.value;
      if (v && "pending" in v) {
        if (cost > 0) await recordLookup(q, { operation: "phone", subjectRef: ref, providerKey: key, servedFrom: "provider", costCents: cost, creditsCharged: 0 });
        // Kept for phoneStatus(), which polls the provider. The request id never leaves this module.
        // A newer request replaces any older one for the same person, so only one is ever checked and billed.
        await q.query("update integrations.phone_requests set status = 'none', finished_at = now() where contact_ref = $1 and status = 'pending'", [ref]);
        await q.query(`insert into integrations.phone_requests(tenant_id, contact_ref, provider_key, request_id, requested_by, next_check_at)
          values (app.current_tenant(), $1, $2, $3, app.current_user_id(), now() + interval '5 seconds')`, [ref, key, v.pending]);
        return { pending: true };
      }
      let phone: string | null = null;
      if (v) try { phone = normaliseContact({ ref, name: "Name hidden", email: null, phone: v.phone }, a.source, { retrievedAt: now, lastVerifiedAt: null }).phone; } catch { /* unusable */ }
      const out = phone ? { phone, dnc: v!.dnc } : null;
      const credits = out ? await charged(out) : 0;
      if (cost > 0 || credits > 0) await recordLookup(q, { operation: "phone", subjectRef: ref, providerKey: key, servedFrom: "provider", costCents: cost, creditsCharged: credits });
      if (out) return { ...out, source: a.source, retrievedAt: now };
    } catch (e) { if (!(e instanceof ProviderError)) throw e; }
  }
  if (answered || !chain.length) return null;
  throw new ProviderUnavailable("phone");
}

/** Give up on a background phone search after this long (the provider keeps results for 30 days). */
const PHONE_GIVE_UP_MS = 30 * 60_000;
type PhoneReq = { id: string; provider_key: string; request_id: string; status: string; next_check_at: Date; created_at: Date };

/**
 * Where a pending phone reveal stands. Checks the provider when the check is due (the queued poll), and bills the number
 * once when it arrives. When the provider finds nothing, the rest of the business's route is tried (revealPhone `after`).
 * The request row is locked, so two checks at once can't bill the same number twice.
 */
export async function phoneStatus(q: Queryable, contactRef: string, opts: { credits: number; who?: ContactWho; charge?: (r: { phone: string; dnc: boolean }) => Promise<number> }): Promise<RevealedPhone | null> {
  const ref = Ref.parse(contactRef);
  const req = (await q.query<PhoneReq>(`select id, provider_key, request_id, status, next_check_at, created_at from integrations.phone_requests
    where contact_ref = $1 order by created_at desc limit 1 for update`, [ref])).rows[0];
  if (!req || req.status !== "pending") return null;
  const old = +req.created_at < Date.now() - PHONE_GIVE_UP_MS;
  const close = async (status: "found" | "none", dnc: boolean | null = null) =>
    q.query("update integrations.phone_requests set status = $2, dnc = $3, checks = checks + 1, finished_at = now() where id = $1", [req.id, status, dnc]);
  const later = async (secs: number) => q.query("update integrations.phone_requests set checks = checks + 1, next_check_at = now() + make_interval(secs => $2) where id = $1", [req.id, secs]);
  if (+req.next_check_at > Date.now()) return { pending: true };
  const a = liveAdapter(req.provider_key);
  if (!a?.pollPhone) { if (old) { await close("none"); return null; } return { pending: true }; }
  const ctx = await caller(q);
  let r;
  try {
    r = await runProviderJob(req.provider_key, ctx, "phone_poll", { contactRef: ref }, (signal) => a.pollPhone!(req.request_id, { signal }),
      (x) => ({ credits: 0, costCents: x.units * (CREDIT_CENTS[req.provider_key] ?? 0) }));
  } catch (e) {
    if (!(e instanceof ProviderError)) throw e;
    if (old) { await close("none"); return null; }
    await later(30);
    return { pending: true };
  }
  const v = r.value;
  const cost = r.units * (CREDIT_CENTS[req.provider_key] ?? 0);
  if (v && "pending" in v) {
    if (old) { await close("none"); return null; }
    await later(Math.ceil(v.retryAfterMs / 1000));
    return { pending: true };
  }
  let phone: string | null = null;
  if (v) try { phone = normaliseContact({ ref, name: "Name hidden", email: null, phone: v.phone }, req.provider_key.toLowerCase(), { retrievedAt: new Date().toISOString(), lastVerifiedAt: null }).phone; } catch { /* unusable */ }
  if (!phone) {
    // The provider may have used credits looking; that cost is ours. The next provider on the route gets a turn.
    if (cost > 0) await recordLookup(q, { operation: "phone", subjectRef: ref, providerKey: req.provider_key, servedFrom: "provider", costCents: cost, creditsCharged: 0 });
    await close("none");
    return revealPhone(q, ref, { ...opts, after: req.provider_key });
  }
  const out = { phone, dnc: v!.dnc };
  const credits = opts.charge ? await opts.charge(out) : opts.credits;
  await recordLookup(q, { operation: "phone", subjectRef: ref, providerKey: req.provider_key, servedFrom: "provider", costCents: cost, creditsCharged: credits });
  await close("found", out.dnc);
  return { ...out, source: req.provider_key.toLowerCase(), retrievedAt: new Date().toISOString() };
}

// ---------- Extra company details and research (providers that offer them, in route order) ----------

const bandOf = (staff: number): CompanyHit["sizeBand"] => (staff <= 10 ? "1–10" : staff <= 50 ? "11–50" : staff <= 200 ? "51–200" : "201–1,000");
/** The company's details are thin: no head count or no city (what the company page needs). A missing founded year alone isn't worth a call. */
export const thinCompany = (c: Pick<CompanyHit, "staff" | "city">) => !c.staff || !c.city;

/**
 * Fills the details a company record is missing (head count, city, founded year, website) from a provider on the business's
 * contact route that offers it, found by the company's domain or name. Only empty fields are filled; what the first
 * provider said is kept. Our cost goes in the lookup ledger under the company's id; the business is charged nothing
 * (company details are part of the search it already paid for). If no provider can help, the record comes back unchanged.
 */
export async function fillCompany<T extends CompanyHit>(q: Queryable, company: T, hint: CompanyHint): Promise<T> {
  if (!thinCompany(company)) return company;
  const chain = (await liveChain(q)).filter(({ a }) => typeof a.fillCompany === "function");
  if (!chain.length) return company;
  const ctx = await caller(q);
  for (const { key, a } of chain) {
    try {
      const r = await runProviderJob(key, ctx, "fillCompany", { companyRef: company.ref }, (signal) => a.fillCompany!(hint, { signal }),
        (x) => ({ credits: 0, costCents: x.units * (CREDIT_CENTS[key] ?? 0) }));
      const cost = r.units * (CREDIT_CENTS[key] ?? 0);
      if (cost > 0) await recordLookup(q, { operation: "enrichCompany", subjectRef: company.ref, providerKey: key, servedFrom: "provider", costCents: cost, creditsCharged: 0 });
      const x = r.value;
      if (!x) continue;
      const staff = company.staff || x.staff;
      return { ...company, staff, sizeBand: company.staff ? company.sizeBand : staff ? bandOf(staff) : company.sizeBand,
        city: company.city || x.city, founded: company.founded ?? x.founded, website: company.website ?? x.website };
    } catch (e) { if (!(e instanceof ProviderError)) throw e; }
  }
  return company;
}

/**
 * Research for a later workspace: a company's news, its social posts, or search interest in keywords. Asked of the first
 * provider on the business's contact route that offers research. Our cost is logged under a hash of the subject (never
 * the domain or keywords themselves); the business is charged nothing here. No provider switched on: an empty list.
 */
export async function research(q: Queryable, ask: ResearchAsk): Promise<ResearchItem[]> {
  const chain = (await liveChain(q)).filter(({ a }) => typeof a.research === "function");
  if (!chain.length) return [];
  const ctx = await caller(q);
  const subject = createHash("sha256").update(JSON.stringify(ask)).digest("hex").slice(0, 32);
  for (const { key, a } of chain) {
    try {
      const r = await runProviderJob(key, ctx, "research", { kind: ask.kind }, (signal) => a.research!(ask, { signal }),
        (x) => ({ credits: 0, costCents: x.units * (CREDIT_CENTS[key] ?? 0) }));
      const cost = r.units * (CREDIT_CENTS[key] ?? 0);
      if (cost > 0) await recordLookup(q, { operation: "research", subjectRef: subject, providerKey: key, servedFrom: "provider", costCents: cost, creditsCharged: 0 });
      return r.value;
    } catch (e) { if (!(e instanceof ProviderError)) throw e; }
  }
  throw new ProviderUnavailable("research");
}

// ---------- Research buyer profiles → prospect searches ----------

export { mapIndustry, mapLocation, mapSize, planSearches, type BuyerProfile } from "./profile-search";
/** Companies found for a buyer profile, and whether signals were used. */
export type ProfileSearchResult = { companies: Sourced<CompanyHit>[]; signalRefs: string[]; unmatched: string[]; signals: "used" | "not_available" | "none"; searches: number };

/**
 * A research buyer profile becomes prospect searches (industry × place × size band), run cache-first through findCompanies.
 * Hiring signals go to the signals source only where this business may use it (TheirStack's tenant allowlist); with live
 * contact data on and no signals source, signal searches are skipped rather than mixed with demo data. No reveals happen.
 */
export async function searchForProfile(q: Queryable, profile: BuyerProfile, opts: { maxCompanies?: number } = {}): Promise<ProfileSearchResult> {
  const plan = planSearches(profile);
  const live = (await liveChain(q)).length > 0;
  const sigOk = (await allowed(q, await signalChain(q))).length > 0 || !live;
  const run = async (fs: CompanyFilters[]) => {
    const out: Sourced<CompanyHit>[] = [];
    let failed = 0;
    for (const f of fs) {
      try { out.push(...await findCompanies(q, f)); } catch (e) { if (e instanceof ProviderUnavailable) failed++; else throw e; }
    }
    if (fs.length && failed === fs.length) throw new ProviderUnavailable("search");
    return out;
  };
  const base = await run(plan.searches);
  const signal = plan.signalSearches.length && sigOk ? await run(plan.signalSearches).catch((e) => { if (e instanceof ProviderUnavailable) return []; throw e; }) : [];
  const { companies, signalRefs } = rankCompanies(base, signal, opts.maxCompanies ?? 50);
  return {
    companies, signalRefs: [...signalRefs], unmatched: plan.unmatched, searches: plan.searches.length + (sigOk ? plan.signalSearches.length : 0),
    signals: !plan.signalSearches.length ? "none" : sigOk ? "used" : "not_available",
  };
}
