import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import * as P from "@/platform/integrations/prospects";
import * as S from "@/products/launch/sales";
import { data as Integrations } from "@/platform/integrations";
import * as C from "@/platform/admin/commands";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { CREDITS_PER_COMPANY, INDUSTRY_IDS, PLACES, searchBody, techSlug, theirstackAdapter } from "@/platform/integrations/adapters/theirstack";
import { setLiveHttp, syncProvider } from "@/platform/integrations/live";
import { getAdapter, servesTenant, supports } from "@/platform/integrations/catalog";
import { setRuntimeClock } from "@/platform/integrations/runtime";
import { termsFor } from "@/platform/integrations/terms";
import { ProviderError } from "@/platform/integrations/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser, seedPriceBook } from "../../../tests/helpers/fixtures";

/**
 * TheirStack as the buying-signals source: companies hiring for a role, using a technology, or with new job postings.
 * Recorded responses in the shape of TheirStack's API reference (2026-12-03); no network, no real credits, fictional companies.
 */

// ---------- Recorded responses ----------
const NORTHSTAR = { id: "northstar-dental-group", name: "Northstar Dental Group", domain: "northstardental.example", city: "Houston", country_code: "US",
  employee_count: 48, founded_year: 2011, annual_revenue_usd_readable: "4.2M", industry_id: 2045, num_jobs_found: 2,
  jobs_found: [{ company: "Northstar Dental Group", job_title: "Bookkeeper", date_posted: "2026-11-30", id: 1 }, { company: "Northstar Dental Group", job_title: "Part-time Bookkeeper", date_posted: "2026-11-21", id: 2 }],
  technologies_found: [{ company_name: "x", confidence: "high", first_date_found: "2025-01-01", jobs: 3, jobs_last_180_days: 3, jobs_last_30_days: 1, jobs_last_7_days: 0,
    last_date_found: "2026-11-30", rank_within_category: 1, relative_occurrence_within_category: 1, technology: { name: "QuickBooks", slug: "quickbooks" } }] };
const BLURRED = { id: "hidden-co", name: "Hidden", has_blurred_data: true };
const SECOND = { id: "lone-pine-dentistry", name: "Lone Pine Dentistry <b>", domain: "https://www.lonepine.example/about", city: "Austin", employee_count: 9, num_jobs_found: 1,
  jobs_found: [{ company: "Lone Pine Dentistry", job_title: "Office Bookkeeper", date_posted: "2026-12-01" }] };
const SEARCH = { data: [NORTHSTAR, BLURRED, SECOND], metadata: { total_companies: 3 } };

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
type Call = { path: string; method: string; body: Record<string, unknown> | null; headers: Record<string, string> };
let calls: Call[] = [];
let replies: Reply[] = [];
const http: Http = async (url, init) => {
  const u = new URL(url);
  calls.push({ path: u.pathname, method: init.method, body: init.body ? JSON.parse(init.body) : null, headers: init.headers });
  const r = replies.shift() ?? (u.pathname === "/v1/billing/credit-balance"
    ? { status: 200, body: { credits: 24000, used_credits: 1000, credits_left: 23000 } }
    : { status: 200, body: SEARCH, headers: { "x-credits-charged": "6", "x-credits-remaining": "22994" } });
  const text = r.body === undefined ? "" : JSON.stringify(r.body);
  const h = Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  return { status: r.status, headers: { get: (n: string) => h[n.toLowerCase()] ?? null }, text: async () => text };
};
const signal = () => new AbortController().signal;
const direct = () => theirstackAdapter({ apiKey: async () => "ts_test_key", http });

// ---------- Fixtures ----------
const meta = { ip: "203.0.113.11", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
let mine: string, other: string, rep: Actor, otherRep: Actor, admin: Actor;
const as = <T>(a: Actor, fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ tenantId: a.tenantId!, userId: a.userId, role: a.role as "sales" }, fn);
const env = { f: process.env.THEIRSTACK_ADAPTER, t: process.env.THEIRSTACK_TENANTS, a: process.env.APOLLO_ADAPTER };
const BOOKKEEPERS = { industry: "Dental clinics" as const, location: "TX", hiringFor: ["bookkeeper"] };
let ledgerFrom = 0;
const ledger = (tenant: string) => db<{ operation: string; provider_key: string; served_from: string; cost_cents: number; credits_charged: number }>(
  "select operation, provider_key, served_from, cost_cents, credits_charged from integrations.lookup_ledger where tenant_id = $1 and id > $2 order by id", [tenant, ledgerFrom]);

beforeAll(async () => {
  await seedPriceBook();
  for (const k of ["TheirStack", "Apollo"]) await db("insert into integrations.providers(key, display_name, category) values ($1,$1,'signals') on conflict do nothing", [k]);
  mine = await makeTenant(`Signals Own ${randomUUID().slice(0, 4)}`);
  other = await makeTenant(`Signals Other ${randomUUID().slice(0, 4)}`);
  for (const id of [mine, other]) {
    await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 100, 'seed', 'opening')", [id]);
    await db("insert into billing.accounts(tenant_id) values ($1) on conflict do nothing", [id]);
  }
  rep = { userId: await makeUser(mine, "sales"), tenantId: mine, role: "sales" };
  otherRep = { userId: await makeUser(other, "sales"), tenantId: other, role: "sales" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  process.env.THEIRSTACK_ADAPTER = "live";
  process.env.APOLLO_ADAPTER = "off";
  process.env.THEIRSTACK_TENANTS = mine;
  setLiveHttp(http);
  const r = await C.setProviderKey(admin, meta, { key: "TheirStack", secret: "ts_live_" + "z".repeat(24) + "9c1e", reason: "Signals test" });
  if (!r.ok) throw new Error(r.error);
});
afterAll(() => {
  process.env.THEIRSTACK_ADAPTER = env.f;
  process.env.THEIRSTACK_TENANTS = env.t;
  process.env.APOLLO_ADAPTER = env.a;
  setLiveHttp();
  setRuntimeClock();
});
beforeEach(async () => {
  calls = []; replies = [];
  process.env.THEIRSTACK_ADAPTER = "live";
  process.env.THEIRSTACK_TENANTS = mine;
  setRuntimeClock({ sleep: async () => {} });
  ledgerFrom = Number((await db<{ n: string }>("select coalesce(max(id), 0) n from integrations.lookup_ledger"))[0].n);
  await db(`update integrations.provider_state set breaker = 'closed', failures = 0, opened_at = null, window_start = now(), window_count = 0, throttled_until = null
    where provider_id = (select id from integrations.providers where key = 'TheirStack')`);
  await db("update integrations.providers set status = 'connected', last_error = null, paused = false where key = 'TheirStack'");
  for (const id of [mine, other]) {
    await db("insert into integrations.routing(tenant_id, choices, updated_at) values ($1, '{}', now()) on conflict (tenant_id) do update set choices = '{}'", [id]);
    await asOwner("delete from integrations.query_cache where tenant_id = $1", [id]);
    await asOwner("delete from integrations.records where tenant_id = $1", [id]);
  }
});
afterEach(() => setRuntimeClock());

describe("TheirStack in the registry", () => {
  it("is registered behind its own flag, for signals and company search only, limited to named businesses", () => {
    const def = getAdapter("TheirStack")!;
    expect(def.flag).toBe("THEIRSTACK_ADAPTER");
    expect(def.ownership).toBe("platform");
    expect(def.tenantsEnv).toBe("THEIRSTACK_TENANTS");
    expect(supports("TheirStack", "data", "getSignals")).toBe(true);
    expect(supports("TheirStack", "data", "findCompanies")).toBe(true);
    expect(supports("TheirStack", "data", "enrichContact")).toBe(false);
    expect(supports("TheirStack", "data", "findContacts")).toBe(false);
    expect(def.limits.perMinute).toBeLessThanOrEqual(240); // TheirStack paid tier: 4 a second
  });
  it("serves only the businesses on its list, and none when the list is empty", () => {
    expect(servesTenant("TheirStack", mine)).toBe(true);
    expect(servesTenant("TheirStack", other)).toBe(false);
    process.env.THEIRSTACK_TENANTS = "";
    expect(servesTenant("TheirStack", mine)).toBe(false);
    expect(servesTenant("Apollo", other)).toBe(true); // providers without a list are unaffected
  });
  it("records the terms as allowing reuse for the business that asked, never across businesses, and not yet confirmed for resale", () => {
    const t = termsFor("theirstack");
    expect(t.confirmed).toBe(false);
    expect(t.shareAcrossBusinesses).toBe(false);
    expect(t.cacheAllowed).toBe(true);
  });
});

describe("the search we send", () => {
  it("turns “companies in Texas hiring bookkeepers” into a hiring filter in Texas", () => {
    const b = searchBody(BOOKKEEPERS);
    expect(b.industry_id_or).toEqual(INDUSTRY_IDS["Dental clinics"]);
    expect(b.job_filters).toEqual({ posted_at_max_age_days: 30, job_country_code_or: ["US"], job_title_or: ["bookkeeper"], job_location_or: [{ id: PLACES.TX.id }] });
    expect(b.company_type).toBe("direct_employer");
    expect(b.limit).toBe(25);
  });
  it("adds technologies, new-posting windows, size, city and companies to leave out", () => {
    const b = searchBody({ industry: "Software", location: "Austin, TX", size: "11–50", technologies: ["QuickBooks Online", "C++"], postedWithinDays: 7, excludeRefs: ["acme", "bad ref!"] });
    expect(b.company_technology_slug_or).toEqual(["quickbooks-online", "c-plus-plus"]);
    expect(b.company_location_pattern_or).toEqual(["Austin"]);
    expect(b).toMatchObject({ min_employee_count: 11, max_employee_count: 50, company_id_not: ["acme"] });
    expect((b.job_filters as Record<string, unknown>).posted_at_max_age_days).toBe(7);
    expect(techSlug("Node.js")).toBe("node.js");
  });
  it("strips anything that could be read as a pattern or markup from job titles", () => {
    const b = searchBody({ industry: "Software", hiringFor: ["(.*)<script>book$keeper"] });
    expect((b.job_filters as { job_title_or: string[] }).job_title_or[0]).not.toMatch(/[()<>*$]/);
  });
});

describe("the adapter", () => {
  it("maps companies into our model with the reason they match, and drops blurred preview records", async () => {
    const r = await direct().findCompanies({ ...BOOKKEEPERS, technologies: ["QuickBooks"] }, { signal: signal() });
    expect(r.value.map((c) => c.ref)).toEqual(["northstar-dental-group", "lone-pine-dentistry"]);
    const n = r.value[0];
    expect(n).toMatchObject({ name: "Northstar Dental Group", industry: "Dental clinics", city: "Houston", staff: 48, sizeBand: "11–50", website: "northstardental.example", revenueBand: "$4.2M" });
    expect(n.signals[0]).toEqual({ kind: "hiring", text: "Hiring a Bookkeeper (+1 more posting)", when: "2026-11-30" });
    expect(n.signals.some((s) => s.kind === "tech" && s.text === "Uses QuickBooks")).toBe(true);
    expect(r.value[1].website).toBe("lonepine.example");
    expect(r.value[1].name).not.toMatch(/</);
    expect(r.units).toBe(6); // what TheirStack says it charged
    expect(calls[0].headers.authorization).toBe("Bearer ts_test_key");
  });
  it("counts 3 credits a company when the charge header is missing", async () => {
    replies = [{ status: 200, body: { data: [NORTHSTAR] } }];
    expect((await direct().findCompanies(BOOKKEEPERS, { signal: signal() })).units).toBe(CREDITS_PER_COMPANY);
  });
  it("makes no call for signals TheirStack doesn't have", async () => {
    const r = await direct().findCompanies({ industry: "Med spas", signals: ["expanding"] }, { signal: signal() });
    expect(r).toEqual({ value: [], units: 0 });
    expect(calls).toHaveLength(0);
  });
  it("reads one company's signals and its details by id, and refuses odd ids without calling", async () => {
    replies = [{ status: 200, body: { data: [NORTHSTAR] }, headers: { "x-credits-charged": "3" } }];
    const s = await direct().getSignals("northstar-dental-group", { signal: signal() });
    expect(s.units).toBe(3);
    expect(s.value[0].kind).toBe("hiring");
    expect(calls[0].body).toMatchObject({ company_id_or: ["northstar-dental-group"], limit: 1 });
    expect((await direct().getSignals("../etc", { signal: signal() })).value).toEqual([]);
    expect(calls).toHaveLength(1);
  });
  it("turns TheirStack's errors into ours, honouring its reset time on a 429", async () => {
    replies = [{ status: 401, body: { error: { code: "invalid_token" } } }];
    await expect(direct().findCompanies(BOOKKEEPERS, { signal: signal() })).rejects.toMatchObject({ kind: "auth" });
    replies = [{ status: 429, headers: { "ratelimit-remaining": "3, 0, 49, 399", "ratelimit-reset": "1, 42, 3600, 86400" } }];
    const e = await direct().findCompanies(BOOKKEEPERS, { signal: signal() }).catch((x) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e).toMatchObject({ kind: "rate_limited", retryAfterMs: 42_000 });
    replies = [{ status: 402 }];
    await expect(direct().findCompanies(BOOKKEEPERS, { signal: signal() })).rejects.toMatchObject({ kind: "server" });
    replies = [{ status: 422, body: { error: { code: "validation" } } }];
    await expect(direct().findCompanies(BOOKKEEPERS, { signal: signal() })).rejects.toMatchObject({ kind: "bad_request" });
  });
  it("reads the credit balance for free", async () => {
    const r = await syncProvider("TheirStack");
    expect(r).toEqual({ ok: true, balanceLabel: "23,000 credits" });
    expect(calls.at(-1)).toMatchObject({ path: "/v1/billing/credit-balance", method: "GET" });
  });
});

describe("signal searches through the prospect functions", () => {
  it("routes a hiring search to TheirStack for the owner's business, logs the cost in the lookup ledger, and never names the source", async () => {
    const hits = await as(rep, (q) => P.findCompanies(q, BOOKKEEPERS));
    expect(hits.map((h) => h.name)).toContain("Northstar Dental Group");
    expect(hits[0].source).toBe("theirstack");
    expect(calls.filter((c) => c.path === "/v1/companies/search")).toHaveLength(1);
    const l = await ledger(mine);
    expect(l).toEqual([{ operation: "search", provider_key: "TheirStack", served_from: "provider", cost_cents: 6 * getAdapter("TheirStack")!.creditCents, credits_charged: 0 }]);
    expect(JSON.stringify(hits.map((h) => ({ ...h, source: undefined })))).not.toMatch(/theirstack/i);
  });
  it("gives other businesses the demo data and never calls TheirStack for them", async () => {
    const hits = await as(otherRep, (q) => P.findCompanies(q, BOOKKEEPERS));
    expect(hits.every((h) => h.source === "demo")).toBe(true);
    expect(calls).toHaveLength(0);
    expect(await ledger(other)).toEqual([]);
  });
  it("uses the demo data for everyone when the signals route is off", async () => {
    await db("update integrations.routing set choices = $2 where tenant_id = $1", [mine, JSON.stringify({ sig: "Off" })]);
    const hits = await as(rep, (q) => P.findCompanies(q, BOOKKEEPERS));
    expect(hits.every((h) => h.source === "demo")).toBe(true);
    expect(calls).toHaveLength(0);
  });
  it("reuses a search for the same business for a day, and a fresh refresh asks again", async () => {
    await as(rep, (q) => P.findCompanies(q, BOOKKEEPERS));
    await as(rep, (q) => P.findCompanies(q, BOOKKEEPERS));
    expect(calls).toHaveLength(1);
    await as(rep, (q) => P.findCompanies(q, BOOKKEEPERS, { fresh: true }));
    expect(calls).toHaveLength(2);
  });
  it("sends known companies as exclusions so a refresh only pays for new ones", async () => {
    await as(rep, (q) => P.findCompanies(q, { ...BOOKKEEPERS, excludeRefs: ["northstar-dental-group"] }, { fresh: true }));
    expect(calls[0].body!.company_id_not).toEqual(["northstar-dental-group"]);
  });
  it("records each company-signals lookup's cost, and falls back to nothing when TheirStack is down", async () => {
    replies = [{ status: 200, body: { data: [NORTHSTAR] }, headers: { "x-credits-charged": "3" } }];
    const s = await as(rep, (q) => Integrations.getSignals(q, "northstar-dental-group"));
    expect(s[0].text).toMatch(/Bookkeeper/);
    expect((await ledger(mine)).map((x) => [x.operation, x.cost_cents])).toEqual([["signals", 3 * getAdapter("TheirStack")!.creditCents]]);
    replies = [{ status: 503 }, { status: 503 }, { status: 503 }];
    expect(await as(rep, (q) => Integrations.getSignals(q, "northstar-dental-group"))).toEqual([]);
  });
  it("stays off entirely when its flag is off", async () => {
    process.env.THEIRSTACK_ADAPTER = "off";
    const hits = await as(rep, (q) => P.findCompanies(q, BOOKKEEPERS));
    expect(hits.every((h) => h.source === "demo")).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("a saved signal search refreshing on TheirStack", () => {
  it("asks only for companies it hasn't found, records each run's cost, and notifies about new ones", async () => {
    const r = await S.saveSignalSearch(rep, meta, { name: `Texas bookkeepers ${randomUUID().slice(0, 4)}`, filters: BOOKKEEPERS });
    if (!r.ok) throw new Error(r.error);
    const id = r.data.id;
    const run = async () => {
      await db("update sales.saved_searches set next_run_at = now() + interval '30 days' where id <> $1 and next_run_at <= now()", [id]);
      await db("update sales.saved_searches set next_run_at = now() - interval '1 minute' where id = $1", [id]);
      return S.refreshSignalSearches();
    };
    expect((await run()).matches).toBe(2);
    expect(calls.at(-1)!.body!.company_id_not).toBeUndefined();
    // Second run: TheirStack is told what we already have, and charges only for what it returns.
    replies = [{ status: 200, body: { data: [] }, headers: { "x-credits-charged": "0" } }];
    expect((await run()).matches).toBe(0);
    expect(new Set(calls.at(-1)!.body!.company_id_not as string[])).toEqual(new Set(["northstar-dental-group", "lone-pine-dentistry"]));
    expect((await ledger(mine)).map((l) => [l.operation, l.cost_cents])).toEqual([["search", 6 * getAdapter("TheirStack")!.creditCents]]);
    const n = await S.unreadNotifications(rep);
    if (!n.ok) throw new Error(n.error);
    expect(n.data.find((x) => x.searchId === id)?.count).toBe(2);
  });
});
