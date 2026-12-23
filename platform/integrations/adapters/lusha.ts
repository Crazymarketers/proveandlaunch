/**
 * Lusha behind the contact contract: the backup source when the first provider has no email or phone for a
 * person, or is unavailable (docs.lusha.com, API V3, read 2026-12-03):
 *  - lookup → POST /v3/contacts/search-and-enrich   one person by LinkedIn URL, email, or first + last name and company.
 *             `reveal` asks for emails or phones only, so an email lookup never pays for a phone. Lusha charges one
 *             search credit per match plus one per revealed field (revealEmail, revealPhone); nothing when no match.
 *  - usage  → GET  /v3/account/usage                 credit balance and rate-limit use (no credits, 5 calls a minute)
 * Lusha can't use another provider's person id, so every lookup is by who the person is. Everything Lusha returns
 * is untrusted: it is validated, trimmed and mapped into ProveAndLaunch's own shape here. Lusha's name never
 * leaves the integrations module (its terms also forbid disclosing it as the source).
 */
import "server-only";
import { z } from "zod";
import { ProviderError } from "../errors";
import { Unsupported, type ContactWho, type DataProvider, type LiveEnriched, type Metered, type PhoneReveal } from "../ports";
import type { Http, HttpResponse } from "./apollo";

/** Lusha's API address. */
export const LUSHA_BASE = "https://api.lusha.com/v3";
/** Source name stored with data that came from this provider. */
export const LUSHA_SOURCE = "lusha";
/** What one Lusha credit costs us, in cents. Set from the Lusha order form; used for cost-per-business tracking. */
export const LUSHA_CREDIT_CENTS = Number(process.env.LUSHA_CREDIT_CENTS ?? 10);

/** Who to look up. Lusha needs a LinkedIn URL, an email, or a first and last name with a company name or domain. */
export type LushaWho = {
  name?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  companyName?: string | null;
  companyDomain?: string | null;
  linkedinUrl?: string | null;
  email?: string | null;
};
/** What a Lusha reveal returns: emails or phones. */
export type LushaReveal = "emails" | "phones";
/** A person as Lusha returns them, cleaned. */
export type LushaPerson = {
  ref: string;                 // Lusha's own contact id
  name: string | null;
  email: string | null;
  emailVerified: boolean;      // a work address Lusha rates A or better
  phone: string | null;
  dnc: boolean;                // the only number found is on a do-not-call list
  companyDomain: string | null;
};
/** Lusha credit balance and rate-limit use, for the console. */
export type LushaUsage = { balance: number | null; balanceLabel: string; rateLimitPct: number | null };

// ---------- Cleaning what we send ----------
const clean = (s: string | null | undefined, max: number) => (s ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, max);
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const EMAIL = /^[^\s@]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const PHONE = /^\+?[0-9]{7,15}$/;
/** The bare domain from a website or URL, or null. */
export const domainOf = (raw: string | null | undefined): string | null => {
  const d = clean(raw, 400).toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/?#:]/)[0];
  return DOMAIN.test(d) && d.length <= 253 ? d : null;
};
/** A cleaned LinkedIn profile URL, or null. */
export function linkedinOf(raw: string | null | undefined): string | null {
  try {
    const u = new URL(clean(raw, 400));
    if (u.protocol !== "https:" || !/^([a-z]{2,3}\.)?linkedin\.com$/.test(u.hostname) || !/^\/in\/[^/]+\/?$/.test(u.pathname)) return null;
    return `https://www.linkedin.com${u.pathname.replace(/\/$/, "")}`;
  } catch { return null; }
}

/** The search item Lusha gets, or null when there isn't enough to identify the person (no call is made). */
export function searchItem(who: LushaWho): Record<string, string> | null {
  const linkedinUrl = linkedinOf(who.linkedinUrl);
  if (linkedinUrl) return { linkedinUrl };
  const email = clean(who.email, 320).toLowerCase();
  if (EMAIL.test(email)) return { email };
  let first = clean(who.firstName, 100), last = clean(who.lastName, 100);
  if (!first || !last) {
    const parts = clean(who.name, 200).split(/\s+/).filter(Boolean);
    if (parts.length >= 2) { first = parts[0].slice(0, 100); last = parts.slice(1).join(" ").slice(0, 100); }
  }
  const companyDomain = domainOf(who.companyDomain);
  const companyName = clean(who.companyName, 200);
  // A name shortened by another provider's people search ("Lo***z") would match the wrong person or no one.
  if (!first || !last || /\*/.test(first + last) || (!companyDomain && !companyName)) return null;
  return { firstName: first, lastName: last, ...(companyDomain ? { companyDomain } : {}), ...(companyName ? { companyName } : {}) };
}

// ---------- Validation of what comes back ----------
const str = (max: number) => z.string().transform((s) => clean(s, max));
const optStr = (max: number) => str(max).nullish().catch(null);
const Email = z.object({ email: optStr(320), type: optStr(20), confidence: optStr(8) }).passthrough();
const Phone = z.object({ number: optStr(32), type: optStr(20), doNotCall: z.boolean().nullish().catch(null) }).passthrough();
const Result = z.object({
  id: z.union([z.string(), z.number()]).transform((v) => clean(String(v), 64)).nullish().catch(null),
  fullName: optStr(200), firstName: optStr(100), lastName: optStr(100),
  emails: z.array(z.unknown()).max(20).nullish().catch(null),
  phones: z.array(z.unknown()).max(20).nullish().catch(null),
  company: z.object({ domain: optStr(400) }).passthrough().nullish().catch(null),
  error: z.object({ code: optStr(40) }).passthrough().nullish().catch(null),
}).passthrough();
const Response = z.object({
  results: z.array(z.unknown()).max(100).default([]),
  billing: z.object({ creditsCharged: z.coerce.number().int().nonnegative().max(1000).catch(0) }).passthrough().nullish().catch(null),
}).passthrough();
const Tier = z.object({ limit: z.coerce.number(), used: z.coerce.number() }).passthrough().nullish().catch(null);
const Usage = z.object({
  credits: z.object({ remaining: z.coerce.number() }).passthrough().nullish().catch(null),
  rateLimits: z.object({ daily: Tier, hourly: Tier, minute: Tier }).passthrough().nullish().catch(null),
}).passthrough();

const each = <T>(schema: z.ZodType<T>, rows: unknown[] | null | undefined) => (rows ?? []).flatMap((r) => { const p = schema.safeParse(r); return p.success ? [p.data] : []; });
const EMAIL_RANK: Record<string, number> = { work: 0, unknown: 1, private: 2 };
const PHONE_RANK: Record<string, number> = { direct: 0, mobile: 1, work: 2, unknown: 3 };

/** Picks the best email (work first, highest confidence) and the best callable phone (direct and mobile first, DNC last). */
export function pickPerson(raw: unknown): LushaPerson | null {
  const p = Result.safeParse(raw);
  if (!p.success || p.data.error?.code || !p.data.id) return null;
  const r = p.data;
  const emails = each(Email, r.emails).filter((e) => e.email && EMAIL.test(e.email))
    .sort((a, b) => (EMAIL_RANK[a.type ?? "unknown"] ?? 1) - (EMAIL_RANK[b.type ?? "unknown"] ?? 1) || (a.confidence ?? "Z").localeCompare(b.confidence ?? "Z"));
  const phones = each(Phone, r.phones).map((x) => ({ ...x, number: x.number?.replace(/[\s().-]/g, "") ?? null })).filter((x) => x.number && PHONE.test(x.number))
    .sort((a, b) => Number(!!a.doNotCall) - Number(!!b.doNotCall) || (PHONE_RANK[a.type ?? "unknown"] ?? 3) - (PHONE_RANK[b.type ?? "unknown"] ?? 3));
  const e = emails[0], ph = phones[0];
  return {
    ref: r.id!,
    name: r.fullName || [r.firstName, r.lastName].filter(Boolean).join(" ") || null,
    email: e?.email?.toLowerCase() ?? null,
    emailVerified: !!e && e.type === "work" && /^A/.test(e.confidence ?? ""),
    phone: ph?.number ?? null,
    dnc: !!ph?.doNotCall,
    companyDomain: domainOf(r.company?.domain),
  };
}

/** Low-level Lusha API client: search, enrich and usage. The key is read on the server per call. */
export function lushaClient(o: { apiKey: () => Promise<string>; http?: Http }) {
  const http: Http = o.http ?? ((url, init) => fetch(url, { ...init, body: init.method === "GET" ? undefined : init.body }));

  async function call(method: "GET" | "POST", path: string, body: unknown, signal: AbortSignal): Promise<unknown> {
    let res: HttpResponse;
    try {
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      res = await http(`${LUSHA_BASE}${path}`, {
        method, signal, body: body === undefined ? "" : JSON.stringify(body),
        headers: { "content-type": "application/json", accept: "application/json", api_key: await o.apiKey() },
      });
    } catch (e) {
      if (signal.aborted) throw new ProviderError("timeout", "Request cancelled after the time limit");
      throw e instanceof ProviderError ? e : new ProviderError("network", "Could not reach Lusha");
    }
    const text = await res.text();
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* plain-text errors */ }
    if (res.status >= 200 && res.status < 300) {
      if (json === null || typeof json !== "object") throw new ProviderError("server", "Lusha sent an unreadable answer");
      return json;
    }
    const msg = `Lusha ${res.status}`;
    // 401 bad key, 402 out of credits, 403 account inactive or V3 not enabled: all stop calls until the super admin acts.
    if (res.status === 401 || res.status === 402 || res.status === 403) throw new ProviderError("auth", res.status === 402 ? `${msg} out of credits` : msg);
    if (res.status === 429) {
      const spent = (h: string) => res.headers.get(h)?.trim() === "0";
      throw new ProviderError("rate_limited", msg, spent("x-daily-requests-left") ? 3_600_000 : spent("x-hourly-requests-left") ? 600_000 : 60_000);
    }
    if (res.status === 451) return { results: [], billing: { creditsCharged: 0 } }; // blocked for legal reasons: treat as no match
    if (res.status >= 500 || res.status === 499) throw new ProviderError("server", msg);
    throw new ProviderError("bad_request", msg);
  }

  return {
    source: LUSHA_SOURCE,

    /** One person, revealing only what was asked. `units` is the Lusha credits the call used. */
    async lookup(who: LushaWho, reveal: LushaReveal, signal: AbortSignal): Promise<{ person: LushaPerson | null; units: number }> {
      const item = searchItem(who);
      if (!item) return { person: null, units: 0 };
      const r = Response.parse(await call("POST", "/contacts/search-and-enrich", { contacts: [{ clientReferenceId: "1", ...item }], reveal: [reveal] }, signal));
      const person = r.results.length ? pickPerson(r.results[0]) : null;
      // Only what was asked for leaves the adapter, so an email lookup never hands back a phone it wasn't priced for.
      const scoped = person && (reveal === "emails" ? { ...person, phone: null, dnc: false } : { ...person, email: null, emailVerified: false });
      return { person: scoped, units: r.billing?.creditsCharged ?? 0 };
    },

    async usage(signal: AbortSignal): Promise<LushaUsage> {
      const u = Usage.parse(await call("GET", "/account/usage", undefined, signal));
      const left = u.credits ? Math.max(0, Math.round(u.credits.remaining)) : null;
      const pcts = [u.rateLimits?.minute, u.rateLimits?.hourly, u.rateLimits?.daily].flatMap((t) => (t && t.limit > 0 ? [Math.round((t.used / t.limit) * 100)] : []));
      return { balance: left, balanceLabel: left == null ? "Not reported" : `${left.toLocaleString("en-US")} credits`, rateLimitPct: pcts.length ? Math.min(100, Math.max(...pcts)) : null };
    },
  };
}
/** A Lusha API client. */
export type LushaClient = ReturnType<typeof lushaClient>;

/**
 * Lusha as a DataProvider. It is only a backup for people's contact details: company search, people search, company
 * details and signals come from the other providers (the registry marks those unsupported, so routing skips Lusha).
 * Lusha can't read another provider's person id, so enrichContact and revealPhone need `who`; without it they return
 * nothing and spend nothing.
 */
export function lushaAdapter(o: { apiKey: () => Promise<string>; http?: Http }): DataProvider {
  const c = lushaClient(o);
  const no = (op: string) => async (): Promise<never> => { throw new Unsupported(op); };
  return {
    findCompanies: no("findCompanies"), findContacts: no("findContacts"), enrichCompany: no("enrichCompany"), getSignals: no("getSignals"),

    async enrichContact(contactRef, { signal }, who?: ContactWho): Promise<Metered<LiveEnriched | null>> {
      if (!who) return { value: null, units: 0 };
      const { person: p, units } = await c.lookup(who, "emails", signal);
      return { value: p && { ref: contactRef, email: p.email, phone: null, verified: p.emailVerified, name: p.name, companyDomain: p.companyDomain }, units };
    },

    async revealPhone(_contactRef, { signal }, who?: ContactWho): Promise<Metered<PhoneReveal>> {
      if (!who) return { value: null, units: 0 };
      const { person: p, units } = await c.lookup(who, "phones", signal);
      return { value: p?.phone ? { phone: p.phone, dnc: p.dnc } : null, units };
    },

    async sync({ signal }) { return c.usage(signal); },
  };
}
