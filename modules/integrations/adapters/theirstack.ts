/**
 * TheirStack behind the data contract: the buying-signals source (theirstack.com/en/docs/api-reference, read 2026-12-03).
 *  - findCompanies → POST /v1/companies/search   companies hiring for a role, using a technology, or with new job postings.
 *                    3 TheirStack credits for each company returned; a company it doesn't return costs nothing.
 *  - getSignals    → POST /v1/companies/search   one company by id, with its recent postings and technologies (3 credits)
 *  - enrichCompany → POST /v1/companies/search   one company by id, no job filter (3 credits)
 *  - sync          → GET  /v1/billing/credit-balance (no credits)
 *  - findContacts, enrichContact: not offered (people come from the contact data route).
 * Paid accounts may make 4 requests a second (free: 10 a minute, 50 an hour, 400 a day); a 429 carries RateLimit-Reset.
 * Every billable answer says what it charged in X-Credits-Charged, which is what we record.
 * Everything TheirStack returns is untrusted: it is validated, trimmed and mapped into ProveAndLaunch's own model here.
 * TheirStack's name never leaves the integrations module.
 */
import "server-only";
import { z } from "zod";
import type { CompanyFilters, CompanyHit, Industry, SignalKind, SizeBand } from "../contract";
import { ProviderError } from "../errors";
import { Unsupported, type DataProvider, type Metered, type Signal, type Sync } from "../ports";
import { bandFor, type Http, type HttpResponse } from "./apollo";

/** TheirStack's API address. */
export const THEIRSTACK_BASE = "https://api.theirstack.com";
/** Source name stored with data that came from this provider. */
export const THEIRSTACK_SOURCE = "theirstack";
/** What one TheirStack credit costs us, in cents. Set from the TheirStack plan; used for cost-per-business tracking. */
export const THEIRSTACK_CREDIT_CENTS = Number(process.env.THEIRSTACK_CREDIT_CENTS ?? 2);
/** TheirStack's price for each company a search returns (docs: pricing/credits). Used when the header is missing. */
export const CREDITS_PER_COMPANY = 3;
/** Results per search. Each costs 3 credits, so this caps one search at 75 credits. */
export const PAGE_SIZE = 25;
/** "New job postings" with no window set means the last 30 days. */
const DEFAULT_DAYS = 30;

/** Our industries → LinkedIn Industry Codes V2, the ids TheirStack filters by (GET /v0/catalog/industries, 2026-12-03). */
export const INDUSTRY_IDS: Record<Industry, number[]> = {
  "Dental clinics": [2045],                      // Dentists
  "Property management": [44, 1759],             // Real Estate; Leasing Residential Real Estate
  "Freight & logistics": [116, 92, 87, 93],      // Transportation, Logistics…; Truck; Freight and Package; Warehousing
  "Med spas": [124],                             // Wellness and Fitness Services (plus the "med spa" description match below)
  "Software": [4],                               // Software Development
};
const INDUSTRY_WORDS: Partial<Record<Industry, string[]>> = { "Med spas": ["med spa", "medical spa", "medspa"] };

/** Places on the search form → GeoNames ids (TheirStack's location catalog, checked 2026-12-03). */
export const PLACES: Record<string, { id: number; city?: string }> = {
  "TX": { id: 4736286 },
  "Austin, TX": { id: 4671654, city: "Austin" },
  "Dallas, TX": { id: 4684888, city: "Dallas" },
  "Houston, TX": { id: 4699066, city: "Houston" },
  "San Antonio, TX": { id: 4726206, city: "San Antonio" },
  "Fort Worth, TX": { id: 4691930, city: "Fort Worth" },
};
const RANGES: Record<SizeBand, [number, number]> = { "1–10": [1, 10], "11–50": [11, 50], "51–200": [51, 200], "201–1,000": [201, 1000] };

// ---------- Cleaning what we send ----------
const clean = (s: string | null | undefined, max: number) => (s ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, max);
/** A job title pattern: letters, numbers, spaces and a few separators, so it can't be read as a regex or an injection. */
const title = (s: string) => clean(s, 80).replace(/[^\p{L}\p{N} &/+.'-]/gu, " ").replace(/\s+/g, " ").trim();
/** "QuickBooks Online" → "quickbooks-online", TheirStack's slug form. */
export const techSlug = (s: string) => clean(s, 80).toLowerCase().replace(/\+/g, "-plus").replace(/[^a-z0-9.#]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
/** TheirStack company ids are slugs ("google", "bright-smile-dental-3"). Anything else never goes in a request. */
const COMPANY_ID = /^[A-Za-z0-9._-]{1,120}$/;

/** The request body for a company search. Exported for tests: it is the whole of what we tell TheirStack. */
export function searchBody(f: CompanyFilters): Record<string, unknown> {
  const body: Record<string, unknown> = {
    limit: PAGE_SIZE, page: 0, company_type: "direct_employer", include_total_results: false,
    industry_id_or: INDUSTRY_IDS[f.industry] ?? [],
  };
  const words = [...(INDUSTRY_WORDS[f.industry] ?? []), ...(f.keywords ? [clean(f.keywords, 120)] : [])].filter(Boolean);
  if (f.keywords) body.company_description_pattern_or = words;
  if (f.size) { body.min_employee_count = RANGES[f.size][0]; body.max_employee_count = RANGES[f.size][1]; }
  const place = f.location ? PLACES[f.location] : undefined;
  if (f.location) body.company_country_code_or = ["US"];
  if (place?.city) body.company_location_pattern_or = [place.city];
  const techs = [...new Set((f.technologies ?? []).map(techSlug).filter(Boolean))].slice(0, 10);
  if (techs.length) { body.company_technology_slug_or = techs; body.expand_technology_slugs = techs; }
  const titles = [...new Set((f.hiringFor ?? []).map(title).filter(Boolean))].slice(0, 10);
  const hiring = titles.length > 0 || !!f.postedWithinDays || !!f.signals?.includes("hiring");
  if (hiring) {
    // Hiring signals: companies with at least one matching job posting in the window, in the place asked for.
    body.job_filters = {
      posted_at_max_age_days: Math.min(Math.max(f.postedWithinDays ?? DEFAULT_DAYS, 1), 90),
      job_country_code_or: ["US"],
      ...(titles.length ? { job_title_or: titles } : {}),
      ...(place ? { job_location_or: [{ id: place.id }] } : {}),
    };
    body.order_by = [{ field: "num_jobs_found", desc: true }];
  } else if (place && !place.city) {
    // A state with no hiring filter: TheirStack filters company HQs by city only, so the state's own postings place them.
    body.job_filters = { posted_at_max_age_days: 90, job_location_or: [{ id: place.id }] };
  }
  const skip = [...new Set((f.excludeRefs ?? []).filter((r) => COMPANY_ID.test(r)))].slice(0, 1000);
  if (skip.length) body.company_id_not = skip;
  return body;
}

// ---------- Validation of what comes back ----------
const str = (max: number) => z.string().transform((s) => clean(s, max));
const optStr = (max: number) => str(max).nullish().catch(null);
const int = z.coerce.number().int().nonnegative().max(100_000_000).nullish().catch(null);
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const DATE = /^\d{4}-\d{2}-\d{2}/;

const Job = z.object({ job_title: optStr(200), date_posted: optStr(30) }).passthrough();
const Tech = z.object({ technology: z.object({ name: optStr(80), slug: optStr(80) }).passthrough(), jobs_last_30_days: int }).passthrough();
const Company = z.object({
  id: str(120).pipe(z.string().regex(COMPANY_ID)), name: str(200).pipe(z.string().min(1)),
  domain: optStr(253), url: optStr(400), city: optStr(120), country_code: optStr(4), employee_count: int, founded_year: int,
  annual_revenue_usd_readable: optStr(20), industry_id: int, has_blurred_data: z.boolean().nullish().catch(null),
  num_jobs_found: int, num_jobs_last_30_days: int,
  jobs_found: z.array(z.unknown()).max(50).nullish().catch(null),
  technologies_found: z.array(z.unknown()).max(50).nullish().catch(null),
  technology_names: z.array(z.string()).max(500).nullish().catch(null),
}).passthrough();
const SearchResponse = z.object({ data: z.array(z.unknown()).max(1000).default([]) }).passthrough();
const Balance = z.object({ credits_left: z.coerce.number().nullish().catch(null), credits: z.coerce.number().nullish().catch(null) }).passthrough();

const each = <T>(schema: z.ZodType<T>, rows: unknown[] | null | undefined) => (rows ?? []).flatMap((r) => { const p = schema.safeParse(r); return p.success ? [p.data] : []; });
const domainOf = (c: z.infer<typeof Company>) => {
  const d = (c.domain ?? c.url ?? "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/?#:]/)[0];
  return DOMAIN.test(d) ? d : null;
};
const article = (t: string) => (/^[aeiou]/i.test(t) ? "an" : "a");
const dayOf = (s: string | null | undefined) => (s && DATE.test(s) ? s.slice(0, 10) : "");

/** Buying signals in our own words: recent postings for the roles asked about, technologies in use, hiring volume. */
export function signalsOf(c: z.infer<typeof Company>, wantTech: string[] = []): Signal[] {
  const out: Signal[] = [];
  const jobs = each(Job, c.jobs_found).filter((j) => j.job_title).sort((a, b) => dayOf(b.date_posted).localeCompare(dayOf(a.date_posted)));
  const n = c.num_jobs_found ?? 0;
  if (jobs[0]) out.push({ kind: "hiring", text: `Hiring ${article(jobs[0].job_title!)} ${jobs[0].job_title}${n > 1 ? ` (+${n - 1} more ${n - 1 === 1 ? "posting" : "postings"})` : ""}`, when: dayOf(jobs[0].date_posted) || "Recently" });
  for (const j of jobs.slice(1, 3)) out.push({ kind: "hiring", text: `Hiring ${article(j.job_title!)} ${j.job_title}`, when: dayOf(j.date_posted) || "Recently" });
  const techs = each(Tech, c.technologies_found).filter((t) => t.technology.name);
  const want = new Set(wantTech);
  for (const t of techs.filter((x) => !want.size || want.has(x.technology.slug ?? "")).slice(0, 3))
    out.push({ kind: "tech" as SignalKind, text: `Uses ${t.technology.name}`, when: t.jobs_last_30_days ? "Seen in job posts this month" : "Seen in job posts" });
  if (!techs.length && !want.size) for (const name of (c.technology_names ?? []).slice(0, 2)) out.push({ kind: "tech", text: `Uses ${clean(name, 80)}`, when: "Seen in job posts" });
  return out.slice(0, 6);
}

/** Maps a company from the signals provider to our CompanyHit. */
export function toHit(c: z.infer<typeof Company>, industry: Industry, size?: SizeBand, wantTech: string[] = []): CompanyHit {
  return {
    ref: c.id, name: c.name, industry, city: c.city ?? "",
    staff: c.employee_count ?? 0, sizeBand: bandFor(c.employee_count ?? null, size), website: domainOf(c),
    founded: c.founded_year && c.founded_year > 1800 ? c.founded_year : null,
    revenueBand: c.annual_revenue_usd_readable ? `$${c.annual_revenue_usd_readable.replace(/^\$/, "")}` : null,
    locations: null, signals: signalsOf(c, wantTech), peopleFound: 0,
  };
}

/** Seconds to wait from RateLimit-Reset ("1, 60, 3600, 86400"): the longest window that has run out, else the shortest. */
function retryAfterMs(res: HttpResponse): number | undefined {
  const resets = (res.headers.get("ratelimit-reset") ?? res.headers.get("retry-after") ?? "").split(",").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0);
  const left = (res.headers.get("ratelimit-remaining") ?? "").split(",").map((s) => Number(s.trim()));
  const out = resets.filter((_, i) => left[i] === 0);
  const secs = out.length ? Math.max(...out) : resets.length ? Math.min(...resets) : NaN;
  return Number.isFinite(secs) ? Math.min(secs, 86_400) * 1000 : undefined;
}

/** The hiring-signals adapter: company search with hiring and technology signals. */
export function theirstackAdapter(o: { apiKey: () => Promise<string>; http?: Http }): DataProvider {
  const http: Http = o.http ?? ((url, init) => fetch(url, init));

  async function call(path: string, method: "GET" | "POST", body: unknown, signal: AbortSignal): Promise<{ json: unknown; charged: number | null }> {
    let res: HttpResponse;
    try {
      res = await http(`${THEIRSTACK_BASE}${path}`, {
        method, signal, ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
        headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${await o.apiKey()}` },
      });
    } catch (e) {
      if (signal.aborted) throw new ProviderError("timeout", "Request cancelled after the time limit");
      throw e instanceof ProviderError ? e : new ProviderError("network", "Could not reach TheirStack");
    }
    const text = await res.text();
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* plain-text errors */ }
    if (res.status >= 200 && res.status < 300) {
      if (json === null || typeof json !== "object") throw new ProviderError("server", "TheirStack sent an unreadable answer");
      const h = Number(res.headers.get("x-credits-charged"));
      return { json, charged: Number.isFinite(h) && h >= 0 && res.headers.get("x-credits-charged") !== null ? Math.round(h) : null };
    }
    const code = String((json as { error?: { code?: unknown; title?: unknown } } | null)?.error?.code ?? "").replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 60);
    const msg = `TheirStack ${res.status}${code ? ` ${code}` : ""}`;
    if (res.status === 401 || res.status === 403) throw new ProviderError("auth", msg);
    // Out of credits: nothing more can be fetched until the plan is topped up. The breaker pauses calls and alerts the console.
    if (res.status === 402) throw new ProviderError("server", `${msg} out of credits`);
    if (res.status === 429) throw new ProviderError("rate_limited", msg, retryAfterMs(res));
    if (res.status >= 500) throw new ProviderError("server", msg);
    throw new ProviderError("bad_request", msg);
  }

  /** Companies from a search, minus blurred (free preview) records, which never reach a business. */
  async function search(body: Record<string, unknown>, signal: AbortSignal) {
    const { json, charged } = await call("/v1/companies/search", "POST", body, signal);
    const rows = each(Company, SearchResponse.parse(json).data).filter((c) => !c.has_blurred_data);
    return { rows, units: charged ?? rows.length * CREDITS_PER_COMPANY };
  }
  const one = (ref: string, withJobs: boolean): Record<string, unknown> => ({
    company_id_or: [ref], limit: 1, page: 0,
    ...(withJobs ? { job_filters: { posted_at_max_age_days: DEFAULT_DAYS }, order_by: [{ field: "num_jobs_found", desc: true }] } : {}),
  });

  return {
    async findCompanies(f, { signal }): Promise<Metered<CompanyHit[]>> {
      // "Opened a new location" and "new website" aren't TheirStack signals: those searches belong to another source.
      if (f.signals?.some((s) => s === "expanding" || s === "website") && !f.hiringFor?.length && !f.technologies?.length && !f.signals.includes("hiring") && !f.signals.includes("tech"))
        return { value: [], units: 0 };
      const want = (f.technologies ?? []).map(techSlug).filter(Boolean);
      const r = await search(searchBody(f), signal);
      return { value: r.rows.map((c) => toHit(c, f.industry, f.size, want)), units: r.units };
    },

    async findContacts() { throw new Unsupported("findContacts"); },
    async enrichContact() { throw new Unsupported("enrichContact"); },

    async enrichCompany(companyRef, { signal }): Promise<Metered<CompanyHit | null>> {
      if (!COMPANY_ID.test(companyRef)) return { value: null, units: 0 };
      const r = await search(one(companyRef, false), signal);
      // TheirStack doesn't classify into our industries; the caller keeps the industry it searched with.
      return { value: r.rows[0] ? toHit(r.rows[0], "Software") : null, units: r.units };
    },

    async getSignals(companyRef, { signal }): Promise<Metered<Signal[]>> {
      if (!COMPANY_ID.test(companyRef)) return { value: [], units: 0 };
      const r = await search(one(companyRef, true), signal);
      return { value: r.rows[0] ? signalsOf(r.rows[0]) : [], units: r.units };
    },

    async sync({ signal }): Promise<Sync> {
      const b = Balance.parse((await call("/v1/billing/credit-balance", "GET", null, signal)).json);
      const left = b.credits_left ?? null;
      return { balance: left === null ? null : Math.max(0, Math.round(left)), balanceLabel: left === null ? "Not reported" : `${Math.max(0, Math.round(left)).toLocaleString("en-US")} credits`, rateLimitPct: null };
    },
  };
}
