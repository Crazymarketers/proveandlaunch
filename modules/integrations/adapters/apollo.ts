/**
 * Apollo.io behind the data contract (docs.apollo.io/reference, re-read 2026-12-03; field mapping in docs/apollo-field-mapping.md):
 *  - findCompanies  → POST /mixed_companies/search      (1 Apollo credit a page; results carry no head count, city or revenue)
 *  - findContacts   → POST /mixed_people/api_search     (no credits; last names come back shortened, no emails or phones)
 *  - enrichContact  → POST /people/match                (1 credit when an email or new details come back; work email only, never a phone)
 *  - enrichCompany  → GET  /organizations/{id}            (1 credit: head count, city, revenue, locations, growth)
 *  - revealPhone    → POST /people/match with reveal_phone_number + poll_only (Apollo finds numbers in the background)
 *  - pollPhone      → GET  /webhook_result/{request_id}   (no credits; 8 more Apollo credits are used when a mobile comes back)
 *  - getSignals     → not offered (buying signals come from the signals provider)
 *  - sync           → POST /usage_stats/credit_usage_stats and /usage_stats/api_usage_stats (no credits)
 * Apollo limits each endpoint per minute, hour and day; a 429 carries retry-after (or 60 s for a platform-wide limit),
 * which the job runtime honours for every later call. Everything Apollo returns is untrusted: it is validated, trimmed
 * and mapped into ProveAndLaunch's own model here.
 */
import "server-only";
import { z } from "zod";
import { SIZE_BANDS, type CompanyFilters, type CompanyHit, type ContactHit, type SizeBand } from "../contract";
import { ProviderError } from "../errors";
import { Unsupported, type DataProvider, type LiveEnriched, type Metered, type PhonePoll, type PhoneReveal, type Signal, type Sync } from "../ports";

/** Apollo's API address. */
export const APOLLO_BASE = "https://api.apollo.io/api/v1";
/** Source name stored with data that came from this provider. */
export const APOLLO_SOURCE = "apollo";
/** What one Apollo credit costs us, in cents. Set from the Apollo order form; used for cost-per-business tracking. */
export const APOLLO_CREDIT_CENTS = Number(process.env.APOLLO_CREDIT_CENTS ?? 7);

/** The parts of a fetch Response the adapter reads (so tests can fake it). */
export type HttpResponse = { status: number; headers: { get(name: string): string | null }; text(): Promise<string>; arrayBuffer?(): Promise<ArrayBuffer> };
/** The fetch the adapter calls (injected in tests). */
export type Http = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => Promise<HttpResponse>;

const INDUSTRY_TAGS: Record<CompanyFilters["industry"], string[]> = {
  "Dental clinics": ["dental"], "Property management": ["property management"], "Freight & logistics": ["logistics", "freight"],
  "Med spas": ["medical spa", "med spa"], "Software": ["software"],
};
const RANGES: Record<SizeBand, string> = { "1–10": "1,10", "11–50": "11,50", "51–200": "51,200", "201–1,000": "201,1000" };
const STATES: Record<string, string> = { AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut", DE: "Delaware",
  FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland",
  MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey",
  NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island",
  SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming", DC: "District of Columbia" };
const ABBR = Object.fromEntries(Object.entries(STATES).map(([k, v]) => [v.toLowerCase(), k]));

/** "TX" → "Texas"; "Austin, TX" → "Austin, Texas". Anything else is passed through. */
export function apolloLocation(loc: string): string {
  const parts = loc.split(",").map((s) => s.trim()).filter(Boolean);
  return parts.map((p) => STATES[p.toUpperCase()] ?? p).join(", ");
}
/** The size band for a staff count, or the fallback when the count is unknown. */
export function bandFor(staff: number | null, fallback?: SizeBand): SizeBand {
  if (staff == null || staff <= 0) return fallback ?? SIZE_BANDS[0];
  return staff <= 10 ? "1–10" : staff <= 50 ? "11–50" : staff <= 200 ? "51–200" : "201–1,000";
}

// ---------- Validation of what comes back ----------
const str = (max: number) => z.string().transform((s) => s.replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, max));
const optStr = (max: number) => str(max).nullish().catch(null);
const int = z.coerce.number().int().nonnegative().max(10_000_000).nullish().catch(null);
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

const Org = z.object({
  id: str(64).pipe(z.string().min(1)), name: str(200).pipe(z.string().min(1)),
  primary_domain: optStr(253), website_url: optStr(400), founded_year: int, estimated_num_employees: int,
  city: optStr(120), state: optStr(120), annual_revenue_printed: optStr(40),
  num_retail_locations: int, organization_headcount_six_month_growth: z.coerce.number().min(-100).max(10_000).nullish().catch(null),
}).passthrough();
const OrgSearch = z.object({ organizations: z.array(z.unknown()).max(200).default([]) }).passthrough();
const Person = z.object({
  id: str(64).pipe(z.string().min(1)), first_name: optStr(100), last_name_obfuscated: optStr(100), last_name: optStr(100), title: optStr(200),
  has_email: z.boolean().nullish().catch(null), has_direct_phone: z.union([z.boolean(), z.string()]).nullish().catch(null),
}).passthrough();
const PeopleSearch = z.object({ people: z.array(z.unknown()).max(200).default([]) }).passthrough();
const Match = z.object({
  request_id_str: z.string().regex(/^-?[0-9]{1,20}$/).nullish().catch(null),
  person: z.object({
    id: str(64), first_name: optStr(100), last_name: optStr(100), email: optStr(320), email_status: optStr(40), match_confidence: optStr(20),
    linkedin_url: optStr(300),
    organization: z.object({ primary_domain: optStr(253) }).passthrough().nullish().catch(null),
    phone_enrichment: z.object({ status: optStr(20) }).passthrough().nullish().catch(null),
  }).passthrough().nullish(),
}).passthrough();
const PolledPhone = z.object({ sanitized_number: optStr(32), status_cd: optStr(40), dnc_status_cd: optStr(40) }).passthrough();
const WebhookResult = z.object({
  webhook_result: z.object({
    credits_consumed: z.coerce.number().min(0).max(1000).nullish().catch(null),
    people: z.array(z.object({ phone_numbers: z.array(PolledPhone).max(20).nullish().catch(null) }).passthrough()).max(10).nullish().catch(null),
  }).passthrough().nullish().catch(null),
}).passthrough();
const Credits = z.object({ credit_usage_stats: z.object({ lead_credit: z.object({ left_over: z.coerce.number(), limit: z.coerce.number().optional() }).passthrough().optional() }).passthrough() }).passthrough();
const Window = z.object({ limit: z.coerce.number(), consumed: z.coerce.number() }).passthrough();
const Usage = z.record(z.string(), z.object({ minute: Window.optional(), hour: Window.optional(), day: Window.optional() }).passthrough().catch({}));

const each = <T>(schema: z.ZodType<T>, rows: unknown[]) => rows.flatMap((r) => { const p = schema.safeParse(r); return p.success ? [p.data] : []; });
const domainOf = (o: z.infer<typeof Org>) => {
  const d = (o.primary_domain ?? o.website_url ?? "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/?#]/)[0];
  return DOMAIN.test(d) ? d : null;
};
const EMAIL = /^[^\s@]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const PHONE = /^\+?[0-9]{7,15}$/;
const LINKEDIN = /^https?:\/\/([a-z]{2,3}\.)?linkedin\.com\/in\/[A-Za-z0-9_%-]{1,100}\/?$/;
/** Apollo ids are 24 hex characters; anything else never goes into a URL path. */
const APOLLO_ID = /^[A-Za-z0-9]{1,64}$/;
/** Matches Apollo is unsure of are not revealed (and Apollo charges nothing for a "none" match). */
const CONFIDENT = new Set(["high", "medium"]);
/** Every people/match parameter goes in the query string, as Apollo's reference documents it. */
const matchQuery = (p: Record<string, string | boolean>) => "?" + new URLSearchParams(Object.entries(p).map(([k, v]) => [k, String(v)])).toString();

/** Six-month head-count growth above 10% is a buying signal ("expanding"). */
function growthSignal(pct: number | null | undefined): Signal[] {
  return pct != null && pct > 10 ? [{ kind: "expanding", text: `Head count up ${Math.round(pct)}% in 6 months`, when: "Last 6 months" }] : [];
}

/**
 * The Apollo data adapter: company search, people search and contact enrichment behind the DataProvider contract. The
 * key is read on the server per call.
 */
export function apolloAdapter(o: { apiKey: () => Promise<string>; credential?: () => Promise<{ kind: "key" | "bearer"; secret: string }>; http?: Http }): DataProvider {
  const http: Http = o.http ?? ((url, init) => fetch(url, init));
  /** A pasted master key goes in x-api-key; an access token from "Sign in with Apollo" (approved partner apps) as a Bearer token. */
  const authHeader = async (): Promise<Record<string, string>> => {
    const c = o.credential ? await o.credential() : { kind: "key" as const, secret: await o.apiKey() };
    return c.kind === "bearer" ? { authorization: `Bearer ${c.secret}` } : { "x-api-key": c.secret };
  };

  /** Calls Apollo. 404s whose error code says a phone result is still being found are returned, not thrown. */
  async function post(path: string, body: unknown, signal: AbortSignal, method = "POST", pass404?: (code: string, json: unknown) => boolean): Promise<unknown> {
    let res: HttpResponse;
    try {
      res = await http(`${APOLLO_BASE}${path}`, {
        method, signal, ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
        headers: { "content-type": "application/json", accept: "application/json", "cache-control": "no-cache", ...(await authHeader()) },
      });
    } catch (e) {
      if (signal.aborted) throw new ProviderError("timeout", "Request cancelled after the time limit");
      throw e instanceof ProviderError ? e : new ProviderError("network", "Could not reach Apollo");
    }
    const text = await res.text();
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* plain-text errors */ }
    if (res.status >= 200 && res.status < 300) {
      if (json === null || typeof json !== "object") throw new ProviderError("server", "Apollo sent an unreadable answer");
      return json;
    }
    const code = String((json as { error_details?: { code?: unknown } } | null)?.error_details?.code ?? "").replace(/[^A-Z0-9_.]/gi, "").slice(0, 80);
    if ((res.status === 404 || res.status === 410 || res.status === 400) && pass404?.(code, json)) return { __status: res.status, code, json };
    const msg = `Apollo ${res.status}${code ? ` ${code}` : ""}`;
    if (res.status === 401 || res.status === 403) throw new ProviderError("auth", msg);
    if (res.status === 429) {
      const after = Number(res.headers.get("retry-after"));
      throw new ProviderError("rate_limited", msg, Number.isFinite(after) && after > 0 ? after * 1000 : code.includes("PLATFORM") ? 60_000 : undefined);
    }
    if (res.status >= 500) throw new ProviderError("server", msg);
    throw new ProviderError("bad_request", msg);
  }

  const toHit = (x: z.infer<typeof Org>, industry: CompanyFilters["industry"], size?: SizeBand): CompanyHit => {
    const st = x.state ? (ABBR[x.state.toLowerCase()] ?? x.state) : "";
    return {
      ref: x.id, name: x.name, industry, city: [x.city, st].filter(Boolean).join(", "),
      staff: x.estimated_num_employees ?? 0, sizeBand: bandFor(x.estimated_num_employees ?? null, size),
      website: domainOf(x), founded: x.founded_year && x.founded_year > 1800 ? x.founded_year : null,
      revenueBand: x.annual_revenue_printed ? `$${x.annual_revenue_printed.replace(/^\$/, "")}` : null,
      locations: x.num_retail_locations && x.num_retail_locations > 1 ? `${x.num_retail_locations.toLocaleString("en-US")} locations` : null,
      signals: growthSignal(x.organization_headcount_six_month_growth), peopleFound: 0,
    };
  };

  return {
    async findCompanies(f, { signal }) {
      // Buying signals (hiring, technologies, recent postings) come from the signals provider, not Apollo.
      if (f.signals?.length || f.hiringFor?.length || f.technologies?.length || f.postedWithinDays) return { value: [], units: 0 };
      const tags = [...INDUSTRY_TAGS[f.industry], ...(f.keywords ? [f.keywords] : [])];
      const body: Record<string, unknown> = { q_organization_keyword_tags: tags, page: 1, per_page: 25 };
      if (f.location) body.organization_locations = [apolloLocation(f.location)];
      if (f.size) body.organization_num_employees_ranges = [RANGES[f.size]];
      const r = OrgSearch.parse(await post("/mixed_companies/search", body, signal));
      const hits: CompanyHit[] = each(Org, r.organizations).map((x) => toHit(x, f.industry, f.size));
      return { value: hits, units: 1 };
    },

    async findContacts(companyRef, { signal }) {
      const r = PeopleSearch.parse(await post("/mixed_people/api_search", { organization_ids: [companyRef], page: 1, per_page: 25 }, signal));
      const hits: ContactHit[] = each(Person, r.people).map((p) => ({
        ref: p.id, companyRef, name: [p.first_name, p.last_name ?? p.last_name_obfuscated].filter(Boolean).join(" ") || "Name hidden", title: p.title ?? "",
        emailMasked: p.has_email ? "•••@•••" : null, phoneMasked: p.has_direct_phone === true || p.has_direct_phone === "Yes" ? "•••" : null,
      }));
      return { value: hits, units: 0 };
    },

    async enrichContact(contactRef, { signal }): Promise<Metered<LiveEnriched | null>> {
      if (!APOLLO_ID.test(contactRef)) return { value: null, units: 0 };
      const r = Match.parse(await post(`/people/match${matchQuery({ id: contactRef, reveal_personal_emails: false, reveal_phone_number: false })}`, {}, signal));
      const p = r.person;
      if (!p) return { value: null, units: 0 };
      if (p.match_confidence && !CONFIDENT.has(p.match_confidence)) return { value: null, units: p.match_confidence === "none" ? 0 : 1 };
      const email = p.email && EMAIL.test(p.email) ? p.email.toLowerCase() : null;
      const verified = !!email && p.email_status === "verified";
      const name = [p.first_name, p.last_name].filter(Boolean).join(" ") || null;
      const d = (p.organization?.primary_domain ?? "").toLowerCase();
      const li = p.linkedin_url?.replace(/^http:/, "https:") ?? "";
      // Phones are a separate, separately priced reveal (revealPhone); nothing here returns one.
      return { value: { ref: contactRef, email, phone: null, verified, name, companyDomain: DOMAIN.test(d) ? d : null, linkedinUrl: LINKEDIN.test(li) ? li : null },
        units: email || name ? 1 : 0 };
    },

    async enrichCompany(companyRef, { signal }): Promise<Metered<CompanyHit | null>> {
      if (!APOLLO_ID.test(companyRef)) return { value: null, units: 0 };
      const r = z.object({ organization: z.unknown().nullish() }).passthrough().parse(await post(`/organizations/${companyRef}`, null, signal, "GET"));
      const org = Org.safeParse(r.organization);
      // Apollo doesn't classify into our industries; the caller keeps the industry it searched with.
      return org.success ? { value: toHit(org.data, "Software"), units: 1 } : { value: null, units: 0 };
    },

    async getSignals(): Promise<Metered<Signal[]>> {
      throw new Unsupported("getSignals");
    },

    async revealPhone(contactRef, { signal }): Promise<Metered<PhoneReveal>> {
      if (!APOLLO_ID.test(contactRef)) return { value: null, units: 0 };
      const r = Match.parse(await post(`/people/match${matchQuery({ id: contactRef, reveal_personal_emails: false, reveal_phone_number: true, poll_only: true })}`, {}, signal));
      const p = r.person;
      // Only "pending" starts a search; "skipped" and "not_attempted" mean no number and no phone credits.
      if (!p || (p.match_confidence && !CONFIDENT.has(p.match_confidence)) || p.phone_enrichment?.status !== "pending" || !r.request_id_str)
        return { value: null, units: 0 };
      return { value: { pending: r.request_id_str }, units: 0 };
    },

    async pollPhone(requestId, { signal }): Promise<Metered<PhonePoll>> {
      if (!/^-?[0-9]{1,20}$/.test(requestId)) return { value: null, units: 0 };
      const res = await post(`/webhook_result/${requestId}`, null, signal, "GET", (code) => code.startsWith("WEBHOOK_RESULT."));
      if (res && typeof res === "object" && "__status" in res) {
        const { code, json } = res as unknown as { code: string; json: unknown };
        if (code === "WEBHOOK_RESULT.NOT_FOUND.RESULT_PENDING") {
          const after = Number((json as { error_details?: { suggestions?: { retry_after_seconds?: unknown }[] } }).error_details?.suggestions?.find((x) => x?.retry_after_seconds)?.retry_after_seconds);
          return { value: { pending: true, retryAfterMs: Number.isFinite(after) && after > 0 ? Math.min(after, 300) * 1000 : 15_000 }, units: 0 };
        }
        return { value: null, units: 0 }; // unknown, expired or invalid request: stop polling
      }
      const w = WebhookResult.parse(res).webhook_result;
      const nums = (w?.people ?? []).flatMap((x) => x.phone_numbers ?? []);
      const best = nums.find((n) => n.status_cd === "valid_number" && n.sanitized_number && PHONE.test(n.sanitized_number))
        ?? nums.find((n) => n.sanitized_number && PHONE.test(n.sanitized_number));
      const units = Math.round(w?.credits_consumed ?? (best ? 8 : 0));
      if (!best?.sanitized_number) return { value: null, units };
      // Anything other than a clear "not found" on the Do Not Call registries is treated as do-not-call.
      return { value: { phone: best.sanitized_number, dnc: !!best.dnc_status_cd && best.dnc_status_cd !== "not_found" }, units };
    },

    async sync({ signal }): Promise<Sync> {
      const c = Credits.parse(await post("/usage_stats/credit_usage_stats", {}, signal));
      const lead = c.credit_usage_stats.lead_credit;
      const u = Usage.parse(await post("/usage_stats/api_usage_stats",
        { endpoints: ["api/v1/mixed_companies/search", "api/v1/mixed_people/api_search", "api/v1/people/match", "api/v1/organizations/show"] }, signal));
      // The busiest window of any endpoint we use: an hourly or daily cap can run out long before the per-minute one.
      const pcts = Object.values(u).flatMap((e) => [e.minute, e.hour, e.day].flatMap((w) => (w && w.limit > 0 ? [Math.round((w.consumed / w.limit) * 100)] : [])));
      return { balance: lead ? Math.max(0, Math.round(lead.left_over)) : null, balanceLabel: lead ? `${Math.max(0, Math.round(lead.left_over)).toLocaleString("en-US")} credits` : "Not reported",
        rateLimitPct: pcts.length ? Math.min(100, Math.max(...pcts)) : null };
    },
  };
}
