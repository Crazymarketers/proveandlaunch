/**
 * Treg (treg.to) behind the data contract. Treg is a marketplace: each routed tool sends our question to the cheapest of
 * many underlying vendors that can answer it, moving on when one misses (treg.to/skill.md and the catalog, read 2026-12-03):
 *  - enrichContact → POST /call/treg.people.email.find    work email by LinkedIn profile or name + company domain.
 *                    We ask Treg to check the mailbox (X-Treg-Route-Verify) and to keep looking past a former employer's
 *                    domain (X-Treg-Route-Domain-Match: strict). Billed per hit; misses are free.
 *  - revealPhone   → POST /call/treg.people.phone.find    a phone number. Async vendors may answer 202 (pending);
 *  - pollPhone     → GET  /calls/{call_id}/result         then the archived answer is read once it is stored.
 *  - fillCompany   → POST /call/treg.companies.enrich     head count, city, founded year and website Apollo leaves out.
 *  - research      → POST /call/treg.companies.news, treg.linkedin.company.posts, treg.google.keywords.trends,
 *                    treg.web.search (market evidence), treg.web.search.publications (academic evidence),
 *                    treg.web.search.news (local news in the business's country)
 *  - sync          → GET  /auth/me (key check) and GET /orgs/{TREG_ORG}/balance (prepaid balance)
 * Every call leaves Apollo and Lusha out of Treg's waterfall (X-Treg-Route-Exclude): their terms allow internal use only,
 * so their data must never reach a business through Treg. Each call has a dollar ceiling (X-Treg-Route-Max-Cost) and an
 * idempotency key, so the runtime's retry after a timeout returns Treg's stored answer instead of paying twice.
 * Our cost is X-Treg-Cost-Micro (micro-dollars), recorded as whole cents rounded up: one Treg "unit" = one cent.
 * Everything Treg returns is untrusted: only the fields the app shows are read, validated and cleaned here; Treg's raw
 * vendor payload is never kept. Treg's name and its vendors' names never leave the integrations module.
 */
import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import { ProviderError } from "../errors";
import {
  Unsupported, type CompanyExtra, type CompanyHint, type ContactWho, type DataProvider, type LiveEnriched, type Metered,
  type PhonePoll, type PhoneReveal, type ResearchAsk, type ResearchItem, type Sync,
} from "../ports";
import type { Http, HttpResponse } from "./apollo";

/** Treg's API address. */
export const TREG_BASE = "https://treg.to";
/** Source name stored with data that came from this provider. */
export const TREG_SOURCE = "treg";
/** One unit = one cent of Treg spend (Treg reports micro-dollars; we round each call up to whole cents). */
export const TREG_CREDIT_CENTS = 1;
/** Vendors Treg must never route to for us. Apollo and Lusha are own-business-only (see terms.ts); add more via TREG_EXCLUDE. */
const EXCLUDE = ["apollo", "lusha"];
const exclude = () => [...new Set([...EXCLUDE, ...(process.env.TREG_EXCLUDE ?? "").split(",").map((s) => s.trim().toLowerCase()).filter((s) => /^[a-z0-9-]{2,40}$/.test(s))])].join(",");
/** Dollar ceilings per call (the whole waterfall). Env overrides are clamped to $0.01–$1. Email $0.05 and phone $0.25 since the
 * pricing review of 2026-12-05: a dearer answer would cost more than the business pays for the lookup (2 and 15 credits). */
const cap = (name: string, dflt: number) => { const v = Number(process.env[name]); return (Number.isFinite(v) && v > 0 ? Math.min(Math.max(v, 0.01), 1) : dflt).toFixed(2); };
const CAPS = { email: () => cap("TREG_MAX_COST_EMAIL", 0.05), phone: () => cap("TREG_MAX_COST_PHONE", 0.25), company: () => cap("TREG_MAX_COST_COMPANY", 0.1), research: () => cap("TREG_MAX_COST_RESEARCH", 0.05) };

// ---------- Cleaning what we send ----------
const clean = (s: string | null | undefined, max: number) => (s ?? "").replace(/<[^>]*>/g, "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const EMAIL = /^[^\s@]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const PHONE = /^\+?[0-9]{7,15}$/;
const CALL_ID = /^[a-f0-9]{32}$|^[0-9]{1,18}$/;
/** The bare domain from a website or URL, or null. */
export const domainOf = (raw: string | null | undefined): string | null => {
  const d = clean(raw, 400).toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/?#:]/)[0];
  return DOMAIN.test(d) && d.length <= 253 ? d : null;
};
function linkedin(raw: string | null | undefined, kind: "in" | "company"): string | null {
  try {
    const u = new URL(clean(raw, 400));
    if (u.protocol !== "https:" || !/^([a-z]{2,3}\.)?linkedin\.com$/.test(u.hostname) || !new RegExp(`^/${kind}/[^/]+/?$`).test(u.pathname)) return null;
    return `https://www.linkedin.com${u.pathname.replace(/\/$/, "")}`;
  } catch { return null; }
}
const safeUrl = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  try { const u = new URL(raw.trim().slice(0, 500)); return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null; } catch { return null; }
};

/**
 * Who to look up, as Treg's people tools take it: a LinkedIn profile, an email (phone and profile lookups only), or a
 * full name with the company's domain. Null when that isn't enough to be sure who it is; then no call is made.
 */
export function personBody(who: ContactWho, o: { allowEmail?: boolean } = {}): Record<string, string> | null {
  const linkedin_url = linkedin(who.linkedinUrl, "in");
  if (linkedin_url) return { linkedin_url };
  const email = clean(who.email, 320).toLowerCase();
  if (o.allowEmail && EMAIL.test(email)) return { email };
  const name = clean(who.name, 200);
  const domain = domainOf(who.companyDomain);
  // A last name shortened by a people search ("Lo***z") would find the wrong person or no one.
  if (!domain || name.split(" ").length < 2 || /\*/.test(name)) return null;
  return { full_name: name, domain };
}
/** A company as treg.companies.enrich takes it: its domain, its LinkedIn page or its name. */
export function companyBody(h: CompanyHint): Record<string, string> | null {
  const domain = domainOf(h.domain);
  if (domain) return { domain };
  const linkedin_url = linkedin(h.linkedinUrl, "company");
  if (linkedin_url) return { linkedin_url };
  const name = clean(h.name, 200);
  return name ? { name } : null;
}

// ---------- Reading what comes back ----------
const optStr = (max: number) => z.string().transform((s) => clean(s, max)).nullish().catch(null);
const Meta = z.object({
  domain_match: z.boolean().nullish().catch(null),
  outcome: optStr(20),
  call_id: optStr(40),
  verification: z.object({ verdict: optStr(30) }).passthrough().nullish().catch(null),
}).passthrough().nullish().catch(null);
const Envelope = z.object({ output: z.record(z.string(), z.unknown()).nullish().catch(null), _treg: Meta }).passthrough();
const VALID = new Set(["valid", "deliverable", "safe", "ok"]);

/** A work email Treg found, or null. Verified only when Treg's mailbox check says valid; an off-domain hit is dropped. */
export function readEmail(raw: unknown): { email: string; verified: boolean; name: string | null } | null {
  const p = Envelope.safeParse(raw);
  if (!p.success || !p.data.output) return null;
  const o = z.object({ email: optStr(320), first_name: optStr(100), last_name: optStr(100) }).passthrough().catch({ email: null, first_name: null, last_name: null }).parse(p.data.output);
  const email = o.email?.toLowerCase() ?? "";
  if (!EMAIL.test(email)) return null;
  // Treg says the mailbox isn't at the company's domain: most likely a former employer, not where they work now.
  if (p.data._treg?.domain_match === false || p.data._treg?.outcome === "weak") return null;
  const verdict = p.data._treg?.verification?.verdict?.toLowerCase() ?? "";
  return { email, verified: VALID.has(verdict), name: [o.first_name, o.last_name].filter(Boolean).join(" ") || null };
}
function readPhone(raw: unknown): string | null {
  const p = Envelope.safeParse(raw);
  const n = p.success ? z.object({ phone: optStr(40) }).passthrough().catch({ phone: null }).parse(p.data.output ?? {}).phone : null;
  const phone = n?.replace(/[\s().-]/g, "") ?? "";
  return PHONE.test(phone) ? phone : null;
}
/** The company fields the app shows, from Treg's answer. Description, industry and LinkedIn aren't kept (not needed). */
export function readCompany(raw: unknown): CompanyExtra | null {
  const p = Envelope.safeParse(raw);
  if (!p.success || !p.data.output) return null;
  const o = z.object({ name: optStr(200), website: optStr(400), domain: optStr(253), employees: z.union([z.string(), z.number()]).nullish().catch(null),
    founded: z.coerce.number().int().nullish().catch(null), location: optStr(200) }).passthrough().safeParse(p.data.output);
  if (!o.success || !o.data.name) return null;
  const first = String(o.data.employees ?? "").replace(/,/g, "").match(/\d+/);
  const staff = first ? Math.min(Number(first[0]), 10_000_000) : 0;
  const founded = o.data.founded && o.data.founded >= 1800 && o.data.founded <= 2100 ? o.data.founded : null;
  // "Austin, Texas, United States" → "Austin, Texas": city and state, like the rest of the app. Some vendors send no commas
  // ("South San Francisco United States", seen live 2026-12-03), so a trailing country name is dropped first.
  const loc = (o.data.location ?? "").replace(/,?\s*(United States( of America)?|USA|U\.S\.A?\.?|Canada|United Kingdom|UK)\s*$/i, "");
  const city = loc.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 2).join(", ").slice(0, 120);
  return { staff, city, founded, website: domainOf(o.data.website) ?? domainOf(o.data.domain) };
}
const isoDay = (v: unknown): string | null => {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const d = new Date(typeof v === "number" && v < 1e12 ? v * 1000 : v);
  return Number.isNaN(+d) || d.getUTCFullYear() < 1990 || d.getUTCFullYear() > 2100 ? null : d.toISOString().slice(0, 10);
};
const firstOf = (r: Record<string, unknown>, keys: string[]) => keys.map((k) => r[k]).find((v) => v !== undefined && v !== null && v !== "");
/** News articles, social posts or a trends series as plain rows. Links must be http(s); text is cleaned and capped. */
export function readResearch(kind: ResearchAsk["kind"], raw: unknown): ResearchItem[] {
  const p = Envelope.safeParse(raw);
  const list = p.success ? p.data.output?.[kind === "news" ? "articles" : kind === "social" ? "posts" : kind === "trends" ? "series" : "results"] : null;
  // News search (local_news) answers in `results` like web search.
  if (!Array.isArray(list)) return [];
  return list.slice(0, 50).flatMap((x): ResearchItem[] => {
    if (!x || typeof x !== "object") return [];
    const r = x as Record<string, unknown>;
    const at = isoDay(firstOf(r, ["published_at", "published_date", "posted_at", "date", "time", "timestamp"]));
    if (kind === "trends") {
      const value = Number(firstOf(r, ["value", "values", "interest"]));
      return at && Number.isFinite(value) ? [{ kind, title: at, url: null, at, value }] : [];
    }
    const title = clean(String(firstOf(r, ["title", "headline", "name", "text", "content", "summary"]) ?? ""), 300);
    if (kind === "web" || kind === "papers" || kind === "local_news") {
      // Provider-native rows (web.search, web.search.publications): only rows with a link are evidence.
      const url = safeUrl(firstOf(r, ["url", "link", "pdf_url", "source_url"]));
      const day = at ?? isoDay(firstOf(r, ["publication_date", "publishedDate", "published", "year"]));
      const snippet = clean(String(firstOf(r, ["snippet", "description", "abstract", "summary", "text", "content"]) ?? ""), 600);
      return title && url ? [{ kind, title, url, at: day, value: null, snippet }] : [];
    }
    return title ? [{ kind, title, url: safeUrl(firstOf(r, ["url", "link", "post_url"])), at, value: null }] : [];
  });
}
/** Treg's charge header (micro-dollars) as whole cents, rounded up so our recorded cost is never below the real one. */
export const centsOf = (micro: string | null | undefined): number => { const n = Number(micro); return Number.isFinite(n) && n > 0 ? Math.ceil(n / 10_000) : 0; };

// ---------- The client ----------
type Answer = { status: number; json: Record<string, unknown> | null; units: number };
const keyFor = (tool: string, body: unknown) => createHash("sha256").update(`${tool}\n${JSON.stringify(body)}\n${new Date().toISOString().slice(0, 13)}`).digest("hex").slice(0, 48);

/** Low-level Treg API client. The key is read on the server per call. */
export function tregClient(o: { apiKey: () => Promise<string>; http?: Http }) {
  const http: Http = o.http ?? ((url, init) => fetch(url, { ...init, body: init.method === "GET" ? undefined : init.body }));

  async function send(method: "GET" | "POST", path: string, body: unknown, signal: AbortSignal, extra: Record<string, string> = {}): Promise<Answer> {
    let res: HttpResponse;
    try {
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      res = await http(`${TREG_BASE}${path}`, {
        method, signal, body: body === undefined ? "" : JSON.stringify(body),
        headers: { "content-type": "application/json", accept: "application/json", "X-Treg-Token": await o.apiKey(), ...extra },
      });
    } catch (e) {
      if (signal.aborted) throw new ProviderError("timeout", "Request cancelled after the time limit");
      throw e instanceof ProviderError ? e : new ProviderError("network", "Could not reach Treg");
    }
    const text = await res.text();
    let json: Record<string, unknown> | null = null;
    try { const j = text ? JSON.parse(text) : null; json = j && typeof j === "object" && !Array.isArray(j) ? j : null; } catch { /* plain-text or HTML errors */ }
    const units = centsOf(res.headers.get("x-treg-cost-micro"));
    if (res.status >= 200 && res.status < 300) {
      if (!json) throw new ProviderError("server", "Treg sent an unreadable answer");
      return { status: res.status, json, units };
    }
    // Messages are ours, never Treg's text: an error body may echo a token or a person's details.
    const code = typeof json?.error === "string" ? json.error : typeof json?.code === "string" ? json.code : "";
    const msg = `Treg ${res.status}${/^[a-z_]{2,40}$/.test(code) ? ` ${code}` : ""}`;
    if (res.status === 404 || res.status === 451 || (res.status === 402 && code === "route_max_cost")) return { status: res.status, json: null, units: 0 };
    // Bad token, empty balance, a tool Treg won't pay for: calls stop until the super admin acts.
    if (res.status === 401 || res.status === 402 || res.status === 403) throw new ProviderError("auth", msg);
    if (res.status === 429) {
      const s = Number(json?.retry_after_s ?? res.headers.get("retry-after"));
      throw new ProviderError("rate_limited", msg, Number.isFinite(s) && s > 0 ? Math.min(s, 86_400) * 1000 : 60_000);
    }
    if (res.status >= 500) throw new ProviderError("server", msg);
    throw new ProviderError("bad_request", msg);
  }
  /** One routed tool call, with Apollo and Lusha excluded, a cost ceiling and an idempotency key. */
  const tool = (name: string, body: Record<string, unknown>, maxCost: string, signal: AbortSignal, extra: Record<string, string> = {}) =>
    send("POST", `/call/${name}`, body, signal, { "X-Treg-Route-Exclude": exclude(), "X-Treg-Route-Max-Cost": maxCost, "Idempotency-Key": keyFor(name, body), ...extra });

  return {
    source: TREG_SOURCE,

    async email(who: ContactWho, signal: AbortSignal) {
      const body = personBody(who);
      if (!body) return { found: null, units: 0 };
      const r = await tool("treg.people.email.find", body, CAPS.email(), signal, { "X-Treg-Route-Verify": "true", ...(body.domain ? { "X-Treg-Route-Domain-Match": "strict" } : {}) });
      return { found: r.json ? readEmail(r.json) : null, units: r.units };
    },

    async phone(who: ContactWho, signal: AbortSignal): Promise<{ value: PhoneReveal; units: number }> {
      const body = personBody(who, { allowEmail: true });
      if (!body) return { value: null, units: 0 };
      const r = await tool("treg.people.phone.find", body, CAPS.phone(), signal);
      if (r.status === 202) {
        const id = Envelope.safeParse(r.json).data?._treg?.call_id ?? "";
        return { value: CALL_ID.test(id) ? { pending: id } : null, units: 0 };
      }
      const phone = r.json ? readPhone(r.json) : null;
      // Treg reports no do-not-call status; the calling module checks the DNC registry and our suppression list before dialing.
      return { value: phone ? { phone, dnc: false } : null, units: r.units };
    },

    async pollPhone(callId: string, signal: AbortSignal): Promise<{ value: PhonePoll; units: number }> {
      if (!CALL_ID.test(callId)) throw new ProviderError("bad_request", "Not a Treg call id");
      const r = await send("GET", `/calls/${callId}/result`, undefined, signal);
      if (!r.json) return { value: { pending: true, retryAfterMs: 30_000 }, units: 0 };
      const rec = z.object({ call: z.object({ cost_micro: z.coerce.number().nullish().catch(null) }).passthrough().nullish().catch(null),
        response: z.object({ body: z.unknown() }).passthrough().nullish().catch(null) }).passthrough().safeParse(r.json);
      const raw = rec.success ? rec.data.response?.body : null;
      let answer: unknown = raw;
      if (typeof raw === "string") try { answer = JSON.parse(raw); } catch { answer = null; }
      if (!answer) return { value: { pending: true, retryAfterMs: 30_000 }, units: 0 };
      const phone = readPhone(answer);
      return { value: phone ? { phone, dnc: false } : null, units: phone ? centsOf(String(rec.data?.call?.cost_micro ?? 0)) : 0 };
    },

    async company(hint: CompanyHint, signal: AbortSignal) {
      const body = companyBody(hint);
      if (!body) return { value: null, units: 0 };
      const r = await tool("treg.companies.enrich", body, CAPS.company(), signal);
      return { value: r.json ? readCompany(r.json) : null, units: r.units };
    },

    async research(ask: ResearchAsk, signal: AbortSignal): Promise<{ value: ResearchItem[]; units: number }> {
      let name: string, body: Record<string, unknown> | null = null;
      if (ask.kind === "news") { name = "treg.companies.news"; const d = domainOf(ask.domain); if (d) body = { domain: d, limit: 10 }; }
      else if (ask.kind === "social") { name = "treg.linkedin.company.posts"; const u = linkedin(ask.linkedinUrl, "company"); if (u) body = { linkedin_url: u, limit: 10 }; }
      else if (ask.kind === "trends") { name = "treg.google.keywords.trends"; const k = ask.keywords.map((s) => clean(s, 80)).filter(Boolean).slice(0, 5); if (k.length) body = { keywords: k, country: "us" }; }
      else if (ask.kind === "local_news") { name = "treg.web.search.news"; const qy = clean(`${clean(ask.query, 90)} ${clean(ask.country, 40)}`, 130); if (clean(ask.query, 90).length >= 3) body = { q: qy, limit: 10 }; }
      else { name = ask.kind === "web" ? "treg.web.search" : "treg.web.search.publications"; const qy = clean(ask.query, 120); if (qy.length >= 3) body = { q: qy, limit: 8 }; }
      if (!body) return { value: [], units: 0 };
      const r = await tool(name, body, CAPS.research(), signal);
      return { value: r.json ? readResearch(ask.kind, r.json) : [], units: r.units };
    },

    async balance(signal: AbortSignal): Promise<Sync> {
      await send("GET", "/auth/me", undefined, signal); // throws "auth" on a bad token
      const org = (process.env.TREG_ORG ?? "").trim();
      if (!/^[a-z0-9-]{1,60}$/i.test(org)) return { balance: null, balanceLabel: "Key works; set TREG_ORG to read the balance", rateLimitPct: null };
      const r = await send("GET", `/orgs/${encodeURIComponent(org)}/balance`, undefined, signal);
      const micro = Number(r.json?.balance_micro);
      if (!Number.isFinite(micro)) return { balance: null, balanceLabel: "Not reported", rateLimitPct: null };
      const usd = Math.round(micro / 10_000) / 100;
      return { balance: usd, balanceLabel: `$${usd.toFixed(2)} prepaid`, rateLimitPct: null };
    },
  };
}
/** A Treg API client. */
export type TregClient = ReturnType<typeof tregClient>;

/**
 * Treg as a DataProvider: the last contact source on the route, the filler for company details the first provider leaves
 * out, and research (news, social posts, search trends). Company search, people lists, full company records and buying
 * signals come from other providers (the registry marks them unsupported, so routing skips Treg). Treg can't read another
 * provider's ids, so every lookup is by who the person or company is; without that it returns nothing and spends nothing.
 */
export function tregAdapter(o: { apiKey: () => Promise<string>; http?: Http }): DataProvider {
  const c = tregClient(o);
  const no = (op: string) => async (): Promise<never> => { throw new Unsupported(op); };
  return {
    findCompanies: no("findCompanies"), findContacts: no("findContacts"), enrichCompany: no("enrichCompany"), getSignals: no("getSignals"),

    async enrichContact(contactRef, { signal }, who?: ContactWho): Promise<Metered<LiveEnriched | null>> {
      if (!who) return { value: null, units: 0 };
      const { found, units } = await c.email(who, signal);
      return { value: found && { ref: contactRef, email: found.email, phone: null, verified: found.verified, name: found.name }, units };
    },
    async revealPhone(_contactRef, { signal }, who?: ContactWho) { return who ? c.phone(who, signal) : { value: null, units: 0 }; },
    async pollPhone(requestId, { signal }) { return c.pollPhone(requestId, signal); },
    async fillCompany(hint, { signal }) { return c.company(hint, signal); },
    async research(ask, { signal }) { return c.research(ask, signal); },
    async sync({ signal }) { return c.balance(signal); },
  };
}
