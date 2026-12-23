import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import * as P from "@/platform/integrations/prospects";
import * as S from "@/products/launch/sales";
import * as C from "@/platform/admin/commands";
import { partners } from "@/platform/admin/console";
import { apolloLocation, bandFor, type Http } from "@/platform/integrations/adapters/apollo";
import { purgeCache, providerHealth, runScheduled, setLiveHttp, syncProvider } from "@/platform/integrations/live";
import { LIMITS, setRuntimeClock } from "@/platform/integrations/runtime";
import { termsFor } from "@/platform/integrations/terms";
import { deliverAlerts, setAlertHttp } from "@/platform/admin/notify";
import { ForbiddenError } from "@/platform/identity/errors";
import { recordOptOut } from "@/platform/privacy/optouts";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser, seedPriceBook } from "../../../tests/helpers/fixtures";

/**
 * The Apollo adapter against recorded responses (shapes from docs.apollo.io, 2026-12-02). No network: a fake
 * transport answers each endpoint, and every test can see exactly which calls were made.
 */

// ---------- Recorded responses ----------
const ORGS = {
  organizations: [
    { id: "5e66b6381e05b4008c8331b8", name: "Bright Smile Dental", website_url: "http://www.brightsmile.example", primary_domain: "brightsmile.example",
      founded_year: 2009, estimated_num_employees: 34, city: "Austin", state: "Texas", annual_revenue_printed: "4.2M" },
    { id: "5e66b6381e05b4008c8331b9", name: "Lakeside <b>Dental</b>\u0007", website_url: "javascript:alert(1)", estimated_num_employees: "7", city: "Round Rock", state: "Texas" },
    { name: "No id, dropped" },
  ],
  pagination: { page: 1, per_page: 25, total_entries: 2 },
};
const PEOPLE = {
  people: [
    { id: "64a7ff0cc4dfae00013df1a5", first_name: "Maria", last_name_obfuscated: "Lo***z", title: "Practice Manager", has_email: true, has_direct_phone: "Yes" },
    { id: "64a7ff0cc4dfae00013df1a6", first_name: "Laura", last_name_obfuscated: "Ch***n", title: "Owner", has_email: false, has_direct_phone: "Maybe: please request" },
  ],
};
const MATCH_MARIA = { person: { id: "64a7ff0cc4dfae00013df1a5", first_name: "Maria", last_name: "Lopez", email: "Maria.Lopez@BrightSmile.example", email_status: "verified",
  contact: { phone_numbers: [{ sanitized_number: "+15125550142" }] } } };
const MATCH_LAURA = { person: { id: "64a7ff0cc4dfae00013df1a6", first_name: "Laura", last_name: "Chen", email: null, email_status: "unavailable" } };
const CREDITS = { credit_usage_stats: { lead_credit: { limit: 10000, left_over: 8412.0 } } };
const USAGE = { '["api/v1/mixed_companies/search"]': { minute: { limit: 200, consumed: 50, left_over: 150 } }, '["api/v1/people/match"]': { minute: { limit: 1000, consumed: 120, left_over: 880 } } };

// ---------- Fake transport ----------
type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | "hang" | "throw";
type Call = { path: string; headers: Record<string, string>; body: Record<string, unknown>; method: string };
let calls: Call[] = [];
let script: Record<string, Reply[]> = {};
const DEFAULTS: Record<string, unknown> = {
  "/mixed_companies/search": ORGS, "/mixed_people/api_search": PEOPLE, "/usage_stats/credit_usage_stats": CREDITS, "/usage_stats/api_usage_stats": USAGE,
};
/** people/match takes its parameters in the query string; they are merged into `body` so tests read them the same way. */
const fromQuery = (qs: URLSearchParams) => Object.fromEntries([...qs].map(([k, v]) => [k, v === "true" ? true : v === "false" ? false : v]));
const ORG_DETAIL = { organization: { ...ORGS.organizations[0], num_retail_locations: 3, organization_headcount_six_month_growth: 18.4 } };
const http: Http = async (url, init) => {
  const u = new URL(url);
  const path = u.pathname.replace("/api/v1", "");
  const body = { ...(JSON.parse(init.body ?? "{}") ?? {}), ...fromQuery(u.searchParams) } as Record<string, unknown>;
  calls.push({ path, headers: init.headers, body, method: init.method });
  const auto = path === "/people/match" ? (body.id === MATCH_LAURA.person.id ? MATCH_LAURA : MATCH_MARIA) : path.startsWith("/organizations/") ? ORG_DETAIL : DEFAULTS[path];
  const r: Reply = script[path]?.shift() ?? { status: 200, body: auto };
  if (r === "throw") throw new TypeError("fetch failed");
  if (r === "hang") return new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
  const text = r.body === undefined ? "" : typeof r.body === "string" ? r.body : JSON.stringify(r.body);
  return { status: r.status, headers: { get: (n: string) => r.headers?.[n.toLowerCase()] ?? null }, text: async () => text };
};
const fail = (path: string, ...replies: Reply[]) => { script[path] = replies; };
const hits = (path: string) => calls.filter((c) => c.path === path).length;

// ---------- Fixtures ----------
const KEY = "apollo_live_" + "k".repeat(20) + "W9xZ";
const meta = { ip: "203.0.113.9", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
let t: string, other: string, rep: Actor, otherRep: Actor, admin: Actor, owner: Actor;
const asRep = <T>(fn: Parameters<typeof withTenant<T>>[1], tenant = t, userId = rep.userId) => withTenant({ tenantId: tenant, userId, role: "sales" }, fn);
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const apolloId = async () => (await db<{ id: string }>("select id from integrations.providers where key = 'Apollo'"))[0].id;
let since = new Date(0);
/** This test's calls to Apollo for the business, oldest first. */
const callLog = async (tenant: string | null = t) => db<{ operation: string; result: string; credits: number; cost_cents: number; attempt: number; error: string | null }>(
  `select operation, result, credits, cost_cents, attempt, error from integrations.provider_calls where provider_id = $1 and tenant_id is not distinct from $2 and at >= $3
   order by at, attempt`, [await apolloId(), tenant, since]);
const flagBefore = process.env.APOLLO_ADAPTER;
const limitsBefore = { ...LIMITS.Apollo };

async function resetProvider() {
  const id = await apolloId();
  await db(`update integrations.provider_state set breaker = 'closed', failures = 0, opened_at = null, window_start = now(), window_count = 0, throttled_until = null
    where provider_id = $1`, [id]);
  await db("update integrations.providers set status = 'connected', last_error = null, paused = false where id = $1", [id]);
}

beforeAll(async () => {
  await seedPriceBook();
  for (const k of ["TheirStack", "Apollo", "Lusha"]) await db("insert into integrations.providers(key, display_name, category) values ($1,$1,'contacts') on conflict do nothing", [k]);
  await db("update integrations.providers set key_type = 'Platform key' where key = 'Apollo'").catch(() => undefined);
  t = await makeTenant(`Apollo Live ${randomUUID().slice(0, 4)}`);
  other = await makeTenant(`Apollo Other ${randomUUID().slice(0, 4)}`);
  for (const id of [t, other]) {
    await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 100, 'seed', 'opening')", [id]);
    await db("insert into billing.accounts(tenant_id) values ($1)", [id]);
  }
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  otherRep = { userId: await makeUser(other, "sales"), tenantId: other, role: "sales" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  process.env.APOLLO_ADAPTER = "live";
  setLiveHttp(http);
  const r = await C.setProviderKey(admin, meta, { key: "Apollo", secret: KEY, reason: "Go-live test" });
  if (!r.ok) throw new Error(r.error);
});
afterAll(async () => {
  process.env.APOLLO_ADAPTER = flagBefore;
  setLiveHttp();
  setRuntimeClock();
  Object.assign(LIMITS.Apollo, limitsBefore);
  await resetProvider();
});
beforeEach(async () => {
  calls = []; script = {};
  setRuntimeClock({ sleep: async () => {} });
  Object.assign(LIMITS.Apollo, limitsBefore);
  await resetProvider();
  await db("delete from integrations.query_cache where tenant_id = any($1)", [[t, other]]);
  since = (await db<{ n: Date }>("select clock_timestamp() n"))[0].n;
});
afterEach(() => setRuntimeClock());

describe("Apollo adapter: mapping recorded responses into our data model", () => {
  it("translates our filters into Apollo's search parameters", async () => {
    await asRep((q) => P.findCompanies(q, { industry: "Dental clinics", location: "Austin, TX", size: "11–50", keywords: "implants" }));
    const c = calls.find((x) => x.path === "/mixed_companies/search")!;
    expect(c.body).toMatchObject({ organization_locations: ["Austin, Texas"], organization_num_employees_ranges: ["11,50"], page: 1, per_page: 25 });
    expect(c.body.q_organization_keyword_tags).toContain("implants");
    expect(c.headers["x-api-key"]).toBe(KEY);
    expect(apolloLocation("Denver, co")).toBe("Denver, Colorado");
    expect(apolloLocation("Lagos")).toBe("Lagos");
    expect(bandFor(34)).toBe("11–50");
    expect(bandFor(null, "51–200")).toBe("51–200");
  });

  it("normalises companies, cleans unsafe text and records where and when they came from", async () => {
    const rows = await asRep((q) => P.findCompanies(q, { industry: "Dental clinics", location: "TX" }));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ ref: "5e66b6381e05b4008c8331b8", name: "Bright Smile Dental", industry: "Dental clinics", city: "Austin, TX", staff: 34, sizeBand: "11–50",
      website: "brightsmile.example", founded: 2009, revenueBand: "$4.2M", signals: [], source: "apollo" });
    expect(Date.now() - Date.parse(rows[0].retrievedAt)).toBeLessThan(60_000);
    expect(rows[1]).toMatchObject({ name: "Lakeside bDental/b", website: null, staff: 7, sizeBand: "1–10", city: "Round Rock, TX" });
  });

  it("returns people with details masked, and charges nothing for the people search", async () => {
    const people = await asRep((q) => P.findContacts(q, "5e66b6381e05b4008c8331b8"));
    expect(calls.find((c) => c.path === "/mixed_people/api_search")!.body).toMatchObject({ organization_ids: ["5e66b6381e05b4008c8331b8"] });
    expect(people[0]).toMatchObject({ name: "Maria Lo***z", title: "Practice Manager", emailMasked: "•••@•••", phoneMasked: "•••", source: "apollo" });
    expect(people[1]).toMatchObject({ emailMasked: null, phoneMasked: null });
    expect(JSON.stringify(people)).not.toContain("@brightsmile");
    expect((await callLog()).find((c) => c.operation === "people")).toMatchObject({ result: "ok", cost_cents: 0 });
  });

  it("reveals a person without asking for personal emails, and marks it verified only when Apollo verified it", async () => {
    const maria = await asRep((q) => P.enrichContact(q, MATCH_MARIA.person.id, { credits: 2 }));
    expect(calls.at(-1)!.body).toEqual({ id: MATCH_MARIA.person.id, reveal_personal_emails: false, reveal_phone_number: false });
    // A phone is its own reveal with its own price: the email reveal never returns one, even when Apollo sends it.
    expect(maria).toMatchObject({ email: "maria.lopez@brightsmile.example", phone: null, verified: true, name: "Maria Lopez", source: "apollo" });
    expect(maria!.verifiedAt).toBe(maria!.retrievedAt);
    const laura = await asRep((q) => P.enrichContact(q, MATCH_LAURA.person.id, { credits: 2 }));
    expect(laura).toMatchObject({ email: null, verified: false, verifiedAt: null });
    const log = (await callLog()).filter((c) => c.operation === "lookup");
    expect(log.map((c) => c.credits)).toEqual([2, 0]); // the business is charged only for verified details
  });

  it("never returns the provider's name to a business", async () => {
    const co = await asRep((q) => P.findCompanies(q, { industry: "Dental clinics" }));
    const ppl = await asRep((q) => P.findContacts(q, co[0].ref));
    const rev = await asRep((q) => P.enrichContact(q, ppl[0].ref, { credits: 2 }));
    const strip = (x: unknown) => JSON.stringify(x, (k, v) => (k === "source" ? undefined : v)); // provenance stays on the server (see sales below)
    expect(strip([co, ppl, rev])).not.toMatch(/apollo/i);
  });
});

describe("Apollo adapter: stored data first, within Apollo's terms", () => {
  it("serves a repeat search from this business's store without calling Apollo", async () => {
    const f = { industry: "Dental clinics", location: "TX" } as const;
    const first = await asRep((q) => P.findCompanies(q, f));
    const again = await asRep((q) => P.findCompanies(q, f));
    expect(hits("/mixed_companies/search")).toBe(1);
    expect(again.map((c) => c.ref)).toEqual(first.map((c) => c.ref));
    expect(again[0].retrievedAt).toBe(new Date(first[0].retrievedAt).toISOString());
    expect((await callLog()).filter((c) => c.operation === "search").map((c) => c.result)).toEqual(["ok", "cached"]);
  });

  it("never shares one business's results with another", async () => {
    await asRep((q) => P.findCompanies(q, { industry: "Dental clinics" }));
    await asRep((q) => P.findCompanies(q, { industry: "Dental clinics" }), other, otherRep.userId);
    expect(hits("/mixed_companies/search")).toBe(2);
    expect(termsFor("apollo").shareAcrossBusinesses).toBe(false);
  });

  it("calls again once the reuse window has passed, and the retention job deletes what is past it", async () => {
    await asRep((q) => P.findCompanies(q, { industry: "Dental clinics" }));
    await db("update integrations.query_cache set retrieved_at = now() - interval '2 days' where tenant_id = $1", [t]);
    await asRep((q) => P.findCompanies(q, { industry: "Dental clinics" }));
    expect(hits("/mixed_companies/search")).toBe(2);
    await db("update integrations.query_cache set retrieved_at = now() - interval '2 days' where tenant_id = $1", [t]);
    expect(await withPlatform(PLATFORM_ACTOR, purgeCache)).toBeGreaterThanOrEqual(1);
    expect(await db("select 1 from integrations.query_cache where tenant_id = $1", [t])).toHaveLength(0);
  });

  it("keeps nothing from a provider whose terms aren't recorded", () => {
    expect(termsFor("zoominfo")).toMatchObject({ cacheAllowed: false, searchReuseDays: 0, contactReuseDays: 0 });
    expect(termsFor("apollo")).toMatchObject({ confirmed: false, searchReuseDays: 1, contactReuseDays: 90 });
  });

  it("keeps the cache and provider state out of every business's reach", async () => {
    await asRep((q) => P.findCompanies(q, { industry: "Dental clinics" }));
    for (const table of ["query_cache", "vault_secrets", "provider_state", "jobs"])
      expect((await asRep((q) => q.query(`select * from integrations.${table}`))).rows).toEqual([]);
  });
});

describe("Apollo adapter: jobs, retries, rate limits, timeouts and the circuit breaker", () => {
  it("retries a server error and succeeds, logging each attempt", async () => {
    fail("/mixed_companies/search", { status: 503, body: { error: "upstream" } });
    const rows = await asRep((q) => P.findCompanies(q, { industry: "Med spas" }));
    expect(rows).toHaveLength(2);
    expect((await callLog()).map((c) => [c.result, c.attempt])).toEqual([["error", 1], ["ok", 2]]);
    const job = (await db<{ status: string; attempts: number }>("select status, attempts from integrations.jobs where tenant_id = $1 order by id desc limit 1", [t]))[0];
    expect(job).toEqual({ status: "done", attempts: 2 });
  });

  it("waits as long as Apollo asks on a 429, then stops calling until that time has passed", async () => {
    const waits: number[] = [];
    setRuntimeClock({ sleep: async (ms) => { waits.push(ms); } });
    fail("/mixed_companies/search", { status: 429, headers: { "retry-after": "2" }, body: { error_details: { code: "RATE_LIMIT" } } },
      { status: 429, headers: { "retry-after": "2" } }, { status: 429, headers: { "retry-after": "2" } });
    await expect(asRep((q) => P.findCompanies(q, { industry: "Software" }))).rejects.toBeInstanceOf(P.ProviderUnavailable);
    expect(waits).toEqual([2000, 2000]);
    calls = [];
    await expect(asRep((q) => P.findCompanies(q, { industry: "Software", keywords: "other" }))).rejects.toBeInstanceOf(P.ProviderUnavailable);
    expect(calls).toHaveLength(0);
    expect((await callLog()).at(-1)).toMatchObject({ result: "rate_limited", error: "Provider asked us to wait" });
  });

  it("keeps under our own per-minute limit", async () => {
    LIMITS.Apollo.perMinute = 2;
    await asRep((q) => P.findContacts(q, "org-1"));
    await asRep((q) => P.findContacts(q, "org-2"));
    await expect(asRep((q) => P.findContacts(q, "org-3"))).rejects.toBeInstanceOf(P.ProviderUnavailable);
    expect(hits("/mixed_people/api_search")).toBe(2);
  });

  it("gives up on a call that doesn't answer in time", async () => {
    Object.assign(LIMITS.Apollo, { timeoutMs: 30, maxAttempts: 2 });
    fail("/people/match", "hang", "hang");
    await expect(asRep((q) => P.enrichContact(q, "slowperson1", { credits: 2 }))).rejects.toBeInstanceOf(P.ProviderUnavailable);
    expect((await callLog()).map((c) => c.result)).toEqual(["timeout", "timeout"]);
  });

  it("opens the breaker after repeated failures, alerts the console, serves stored data, then closes after a good trial call", async () => {
    const f = { industry: "Dental clinics", location: "Austin, TX" } as const;
    await asRep((q) => P.findCompanies(q, f)); // stored for this business
    await db("update integrations.query_cache set retrieved_at = now() - interval '3 days' where tenant_id = $1", [t]); // stale
    Object.assign(LIMITS.Apollo, { maxAttempts: 1, breakerAfter: 3 });
    fail("/mixed_people/api_search", { status: 500 }, { status: 500 }, { status: 500 });
    for (let i = 0; i < 3; i++) await expect(asRep((q) => P.findContacts(q, `org-${i}`))).rejects.toBeInstanceOf(P.ProviderUnavailable);
    const st = (await db<{ breaker: string }>("select breaker from integrations.provider_state where provider_id = $1", [await apolloId()]))[0];
    expect(st.breaker).toBe("open");
    expect((await db<{ status: string }>("select status from integrations.providers where key = 'Apollo'"))[0].status).toBe("down");
    expect(await db("select 1 from admin.incidents where title = 'Apollo is failing' and resolved_at is null")).toHaveLength(1);
    expect(await db("select 1 from platform.events_outbox where type = 'integration.status_changed' and payload->>'to' = 'down'")).not.toHaveLength(0);

    calls = [];
    const stale = await asRep((q) => P.findCompanies(q, f)); // breaker open: no call, the business's stored results instead
    expect(calls).toHaveLength(0);
    expect(stale[0]).toMatchObject({ name: "Bright Smile Dental", source: "apollo" });

    setRuntimeClock({ sleep: async () => {}, now: () => Date.now() + 61_000 }); // past the cool-down: one trial call
    await asRep((q) => P.findContacts(q, "org-ok"));
    expect((await db<{ breaker: string }>("select breaker from integrations.provider_state where provider_id = $1", [await apolloId()]))[0].breaker).toBe("closed");
    expect((await db<{ status: string }>("select status from integrations.providers where key = 'Apollo'"))[0].status).toBe("connected");
    await db("update admin.incidents set resolved_at = now() where title = 'Apollo is failing'");
  });

  it("sends the super admin a Slack alert when the breaker trips, once per outage", async () => {
    await db("update admin.incidents set notified_at = now() where notified_at is null");
    await db("update admin.security_alerts set notified_at = now() where notified_at is null");
    const sent: string[] = [];
    setAlertHttp(async (_url, init) => { sent.push(JSON.parse(String(init.body)).text); return new Response("ok"); });
    process.env.ALERT_SLACK_WEBHOOK_URL = "https://hooks.slack.com/services/T000/B000/XXXX";
    try {
      Object.assign(LIMITS.Apollo, { maxAttempts: 1, breakerAfter: 2 });
      fail("/mixed_people/api_search", { status: 500 }, { status: 500 }, { status: 500 });
      for (let i = 0; i < 3; i++) await expect(asRep((q) => P.findContacts(q, `trip-${i}`))).rejects.toBeInstanceOf(P.ProviderUnavailable);
      expect((await deliverAlerts()).sent).toBe(1);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("Apollo is failing");
      expect(sent[0]).toContain("/console/health/");
      expect(await deliverAlerts()).toEqual({ sent: 0, failed: 0 }); // once, not every run
    } finally {
      setAlertHttp(null);
      delete process.env.ALERT_SLACK_WEBHOOK_URL;
    }
  });

  it("raises a new incident when the breaker trips again after the admin resolved the last one, while the provider is still down", async () => {
    Object.assign(LIMITS.Apollo, { maxAttempts: 1, breakerAfter: 1 });
    fail("/mixed_people/api_search", { status: 500 });
    await expect(asRep((q) => P.findContacts(q, "again-1"))).rejects.toBeInstanceOf(P.ProviderUnavailable);
    expect((await db<{ status: string }>("select status from integrations.providers where key = 'Apollo'"))[0].status).toBe("down");
    await db("update admin.incidents set status = 'resolved', resolved_at = now() where title = 'Apollo is failing'");

    setRuntimeClock({ sleep: async () => {}, now: () => Date.now() + 61_000 }); // cool-down over: the trial call fails too
    fail("/mixed_people/api_search", { status: 500 });
    await expect(asRep((q) => P.findContacts(q, "again-2"))).rejects.toBeInstanceOf(P.ProviderUnavailable);
    expect(await db("select 1 from admin.incidents where title = 'Apollo is failing' and status <> 'resolved'")).toHaveLength(1);
    await db("update admin.incidents set status = 'resolved', resolved_at = now() where title = 'Apollo is failing'");
  });

  it("stops at once on a rejected key, marks it disconnected and doesn't retry", async () => {
    fail("/people/match", { status: 401, body: { error: "Invalid access credentials." } });
    await expect(asRep((q) => P.enrichContact(q, "person1", { credits: 2 }))).rejects.toBeInstanceOf(P.ProviderUnavailable);
    expect(hits("/people/match")).toBe(1);
    expect((await db<{ status: string }>("select status from integrations.providers where key = 'Apollo'"))[0].status).toBe("disconnected");
    await db("update admin.incidents set resolved_at = now() where title = 'Apollo rejected our key'");
  });

  it("maps network failures and unreadable answers to provider errors", async () => {
    Object.assign(LIMITS.Apollo, { maxAttempts: 1 });
    fail("/mixed_people/api_search", "throw", { status: 200, body: "<html>oops</html>" }, { status: 422, body: { error: "bad" } });
    for (let i = 0; i < 3; i++) await expect(asRep((q) => P.findContacts(q, `org-${i}`))).rejects.toBeInstanceOf(P.ProviderUnavailable);
    expect((await callLog()).map((c) => c.error)).toEqual(["Could not reach Apollo", "Apollo sent an unreadable answer", "Apollo 422"]);
  });

  it("never writes the key or personal details into the call log or the jobs", async () => {
    fail("/people/match", { status: 500, body: { error: `bad key ${KEY} for maria.lopez@brightsmile.example` } });
    await asRep((q) => P.enrichContact(q, MATCH_MARIA.person.id, { credits: 2 }));
    const text = JSON.stringify([await db("select * from integrations.provider_calls"), await db("select * from integrations.jobs"), await db("select * from platform.audit_log")]);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("maria.lopez@");
  });
});

describe("Apollo in the sales workspace", () => {
  it("stores where each company and person came from, when, and when the details were last verified", async () => {
    const co = ok(await S.searchCompanies(rep, { industry: "Dental clinics", location: "Austin, TX" })).find((c) => c.name === "Bright Smile Dental")!;
    expect(JSON.stringify(co)).not.toMatch(/apollo/i);
    const d = ok(await S.companyDetail(rep, co.id))!;
    expect(JSON.stringify(d)).not.toMatch(/apollo/i);
    const maria = d.people.find((p) => p.name.startsWith("Maria"))!;
    const r = ok(await S.revealContact(rep, meta, { contactId: maria.id }));
    expect(r).toMatchObject({ email: "maria.lopez@brightsmile.example", verified: true, charged: 2 });
    const [c] = await db<{ source: string; retrieved_at: Date }>("select source, retrieved_at from sales.companies where id = $1", [co.id]);
    expect(c.source).toBe("apollo");
    const [p] = await db<{ source: string; verified_at: Date | null; name: string }>("select source, verified_at, name from sales.contacts where id = $1", [maria.id]);
    expect(p).toMatchObject({ source: "apollo", name: "Maria Lopez" });
    expect(p.verified_at).toBeInstanceOf(Date);

    calls = [];
    expect(ok(await S.revealContact(rep, meta, { contactId: maria.id }))).toMatchObject({ charged: 0 }); // reused within 90 days, no call
    expect(hits("/people/match")).toBe(0);
    await db("update sales.contacts set verified_at = now() - interval '91 days' where id = $1", [maria.id]);
    // The integrations store keeps its own copy (cache-first); age it too, as 91 days would.
    await db("update integrations.records set retrieved_at = now() - interval '91 days', last_verified_at = now() - interval '91 days' where tenant_id = $1 and kind = 'contact'", [t]);
    expect(ok(await S.revealContact(rep, meta, { contactId: maria.id }))).toMatchObject({ verified: true });
    expect(hits("/people/match")).toBe(1); // re-checked after 90 days
  });
});

// ---------- Phone reveals (priced apart from email, decision 2026-12-03) ----------
const REQ = "7340987654321";
const PHONE_PENDING = { request_id_str: REQ, person: { ...MATCH_MARIA.person, match_confidence: "high", phone_enrichment: { status: "pending" } } };
const PHONE_SKIPPED = { person: { ...MATCH_MARIA.person, match_confidence: "high", phone_enrichment: { status: "skipped" } } };
const STILL_LOOKING = { status: 404, body: { error_details: { code: "WEBHOOK_RESULT.NOT_FOUND.RESULT_PENDING", suggestions: [{ retry_after_seconds: 20 }] } } };
const NUMBER = (dnc = "not_found") => ({ status: 200, body: { webhook_result: { credits_consumed: 8, people: [{ id: MATCH_MARIA.person.id,
  phone_numbers: [{ sanitized_number: "+15125550177", status_cd: "valid_number", dnc_status_cd: dnc }] }] } } });
const due = (tenant = t) => db("update integrations.phone_requests set next_check_at = now() - interval '1 second' where tenant_id = $1 and status = 'pending'", [tenant]);
const phoneRows = (tenant = t) => db<{ credits_charged: number; cost_cents: number; provider_key: string }>(
  "select credits_charged, cost_cents, provider_key from integrations.lookup_ledger where tenant_id = $1 and operation = 'phone' order by id", [tenant]);

/** A business of its own with a salesperson, credits and one company found through Apollo. */
async function freshBusiness(label: string) {
  const id = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 100, 'seed', 'opening')", [id]);
  await db("insert into billing.accounts(tenant_id) values ($1)", [id]);
  const r: Actor = { userId: await makeUser(id, "sales"), tenantId: id, role: "sales" };
  const co = ok(await S.searchCompanies(r, { industry: "Dental clinics", location: "Austin, TX" })).find((c) => c.name === "Bright Smile Dental")!;
  const maria = ok(await S.companyDetail(r, co.id))!.people.find((p) => p.name.startsWith("Maria"))!;
  const balance = async () => (await db<{ b: number }>("select coalesce(sum(delta),0)::int b from billing.credit_ledger where tenant_id = $1", [id]))[0].b;
  return { id, r, co, maria, balance };
}

describe("Apollo phone reveals", () => {
  it("asks for the number in the background, without personal emails, and charges nothing up front", async () => {
    fail("/people/match", { status: 200, body: PHONE_PENDING });
    expect(await asRep((q) => P.revealPhone(q, MATCH_MARIA.person.id, { credits: 10 }))).toEqual({ pending: true });
    expect(calls.at(-1)!.body).toEqual({ id: MATCH_MARIA.person.id, reveal_personal_emails: false, reveal_phone_number: true, poll_only: true });
    const [req] = await db<{ request_id: string; status: string; provider_key: string }>("select request_id, status, provider_key from integrations.phone_requests where tenant_id = $1 order by created_at desc limit 1", [t]);
    expect(req).toEqual({ request_id: REQ, status: "pending", provider_key: "Apollo" });
    expect((await phoneRows()).filter((x) => x.credits_charged > 0)).toHaveLength(0);
  });

  it("waits as long as Apollo says, bills the number once when it arrives, and never bills a second check", async () => {
    fail("/people/match", { status: 200, body: PHONE_PENDING });
    await asRep((q) => P.revealPhone(q, MATCH_MARIA.person.id, { credits: 10 }));
    expect(await asRep((q) => P.phoneStatus(q, MATCH_MARIA.person.id, { credits: 10 }))).toEqual({ pending: true }); // not due yet: no call
    expect(hits(`/webhook_result/${REQ}`)).toBe(0);
    await due();
    fail(`/webhook_result/${REQ}`, STILL_LOOKING, NUMBER());
    expect(await asRep((q) => P.phoneStatus(q, MATCH_MARIA.person.id, { credits: 10 }))).toEqual({ pending: true });
    const [r] = await db<{ s: number }>("select extract(epoch from next_check_at - now())::int s from integrations.phone_requests where tenant_id = $1 and status = 'pending' order by created_at desc limit 1", [t]);
    expect(r.s).toBeGreaterThanOrEqual(18); // Apollo's retry_after_seconds
    await due();
    expect(await asRep((q) => P.phoneStatus(q, MATCH_MARIA.person.id, { credits: 10 }))).toMatchObject({ phone: "+15125550177", dnc: false, source: "apollo" });
    expect(calls.find((c) => c.path === `/webhook_result/${REQ}`)!.method).toBe("GET");
    expect(await asRep((q) => P.phoneStatus(q, MATCH_MARIA.person.id, { credits: 10 }))).toBeNull(); // settled: nothing more to bill
    const rows = await phoneRows();
    expect(rows.filter((x) => x.credits_charged > 0)).toEqual([expect.objectContaining({ credits_charged: 10, provider_key: "Apollo" })]);
    expect(rows.at(-1)!.cost_cents).toBeGreaterThan(0); // Apollo's 8 credits for the mobile number are our cost
  });

  // Pricing review 2026-12-05: the data source bills us for Do Not Call numbers too, so they are charged and marked.
  it("charges for a number on a Do Not Call list and marks it", async () => {
    fail("/people/match", { status: 200, body: PHONE_PENDING });
    await asRep((q) => P.revealPhone(q, MATCH_MARIA.person.id, { credits: 10 }), other, otherRep.userId);
    await due(other);
    fail(`/webhook_result/${REQ}`, NUMBER("on_dnc_list"));
    expect(await asRep((q) => P.phoneStatus(q, MATCH_MARIA.person.id, { credits: 10 }), other, otherRep.userId)).toMatchObject({ dnc: true });
    expect((await phoneRows(other)).map((x) => x.credits_charged)).toEqual([10]);
  });

  it("stops without a charge when Apollo has no number, forgets the request or isn't sure who the person is", async () => {
    const billed = (await phoneRows()).filter((x) => x.credits_charged > 0).length;
    fail("/people/match", { status: 200, body: PHONE_SKIPPED }, { status: 200, body: { person: { ...MATCH_MARIA.person, match_confidence: "low", phone_enrichment: { status: "pending" } }, request_id_str: REQ } });
    expect(await asRep((q) => P.revealPhone(q, MATCH_MARIA.person.id, { credits: 10 }))).toBeNull();
    expect(await asRep((q) => P.revealPhone(q, MATCH_MARIA.person.id, { credits: 10 }))).toBeNull();
    fail("/people/match", { status: 200, body: PHONE_PENDING });
    await asRep((q) => P.revealPhone(q, MATCH_MARIA.person.id, { credits: 10 }));
    await due();
    fail(`/webhook_result/${REQ}`, { status: 404, body: { error_details: { code: "WEBHOOK_RESULT.NOT_FOUND.REQUEST_ID_UNKNOWN" } } });
    expect(await asRep((q) => P.phoneStatus(q, MATCH_MARIA.person.id, { credits: 10 }))).toBeNull();
    expect(await db("select 1 from integrations.phone_requests where tenant_id = $1 and status = 'pending'", [t])).toHaveLength(0);
    expect((await phoneRows()).filter((x) => x.credits_charged > 0)).toHaveLength(billed);
  });

  it("refuses an email reveal Apollo isn't sure about, and charges nothing for it", async () => {
    fail("/people/match", { status: 200, body: { person: { ...MATCH_MARIA.person, id: "64a7ff0cc4dfae00013df1b0", match_confidence: "none" } } });
    expect(await asRep((q) => P.enrichContact(q, "64a7ff0cc4dfae00013df1b0", { credits: 2 }))).toBeNull();
    expect((await callLog()).filter((c) => c.operation === "lookup").map((c) => c.credits)).toEqual([0]);
  });

  it("keeps phone requests inside each business", async () => {
    fail("/people/match", { status: 200, body: PHONE_PENDING });
    await asRep((q) => P.revealPhone(q, MATCH_MARIA.person.id, { credits: 10 }));
    const mine = (await asRep((q) => q.query("select tenant_id from integrations.phone_requests"))).rows;
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((r) => r.tenant_id === t)).toBe(true);
    await expect(asRep((q) => q.query("insert into integrations.phone_requests(tenant_id, contact_ref, provider_key, request_id) values ($1, 'x', 'Apollo', '1')", [other]))).rejects.toThrow();
    expect(JSON.stringify(await db("select * from integrations.phone_requests"))).not.toContain("+1512"); // the number is never kept here
  });

  it("lets a salesperson reveal a number at its own price, once, with the audit entry, and polls until it arrives", async () => {
    const b = await freshBusiness("Phone Biz");
    const before = await b.balance();
    fail("/people/match", { status: 200, body: PHONE_PENDING });
    expect(ok(await S.revealPhone(b.r, meta, { contactId: b.maria.id }))).toMatchObject({ state: "pending", charged: 0 });
    expect(ok(await S.checkPhone(b.r, meta, { contactId: b.maria.id }))).toMatchObject({ state: "pending" }); // not due yet
    await due(b.id);
    fail(`/webhook_result/${REQ}`, NUMBER());
    const [x, y] = await Promise.all([S.checkPhone(b.r, meta, { contactId: b.maria.id }), S.checkPhone(b.r, meta, { contactId: b.maria.id })]); // a double click
    expect([ok(x).charged, ok(y).charged].sort()).toEqual([0, 15]);
    expect(await b.balance()).toBe(before - 15);
    expect(ok(await S.revealPhone(b.r, meta, { contactId: b.maria.id }))).toMatchObject({ state: "ok", phone: "+15125550177", charged: 0 });
    const d = ok(await S.companyDetail(b.r, b.co.id))!;
    expect(d.people.find((p) => p.id === b.maria.id)).toMatchObject({ phone: "+15125550177", phoneState: "ok", phoneDnc: false });
    expect(JSON.stringify(d)).not.toMatch(/apollo/i);
    const audit = await db<{ action: string }>("select action from platform.audit_log where tenant_id = $1 and action like 'prospect.phone%' order by at", [b.id]);
    expect(audit.map((a) => a.action)).toEqual(["prospect.phone_requested", "prospect.phone_revealed"]);
    expect(JSON.stringify(await db("select * from platform.audit_log where tenant_id = $1", [b.id]))).not.toContain("+1512");
  });

  it("never charges for the number of someone who opted out, and keeps it hidden", async () => {
    const b = await freshBusiness("Opt Out Biz");
    const before = await b.balance();
    await withTenant({ tenantId: b.id, userId: b.r.userId, role: "sales" }, (q) => recordOptOut(q, { phone: "+15125550177", note: "test" }));
    fail("/people/match", { status: 200, body: PHONE_PENDING });
    ok(await S.revealPhone(b.r, meta, { contactId: b.maria.id }));
    await due(b.id);
    fail(`/webhook_result/${REQ}`, NUMBER());
    expect(ok(await S.checkPhone(b.r, meta, { contactId: b.maria.id }))).toMatchObject({ state: "none", phone: null, charged: 0 });
    expect(await b.balance()).toBe(before);
  });

  it("looks up a company's details the first time it's opened when the search didn't include them, and only once", async () => {
    const bare = { organizations: [{ id: "5e66b6381e05b4008c8331b8", name: "Bright Smile Dental", primary_domain: "brightsmile.example" }] };
    const id = await makeTenant(`Bare Search ${randomUUID().slice(0, 4)}`);
    await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 100, 'seed', 'opening')", [id]);
    await db("insert into billing.accounts(tenant_id) values ($1)", [id]);
    const r: Actor = { userId: await makeUser(id, "sales"), tenantId: id, role: "sales" };
    fail("/mixed_companies/search", { status: 200, body: bare });
    const co = ok(await S.searchCompanies(r, { industry: "Dental clinics", location: "Austin, TX" }))[0];
    expect(co).toMatchObject({ staff: 0, city: "" });
    const d = ok(await S.companyDetail(r, co.id))!;
    expect(calls.find((c) => c.path === "/organizations/5e66b6381e05b4008c8331b8")!.method).toBe("GET");
    expect(d.company).toMatchObject({ staff: 34, city: "Austin, TX", industry: "Dental clinics", locations: "3 locations",
      signals: [expect.objectContaining({ kind: "expanding", text: "Head count up 18% in 6 months" })] });
    ok(await S.companyDetail(r, co.id));
    expect(hits("/organizations/5e66b6381e05b4008c8331b8")).toBe(1);
  });

  it("reports the busiest of Apollo's minute, hourly and daily limits", async () => {
    fail("/usage_stats/api_usage_stats", { status: 200, body: { '["api/v1/people/match"]': { minute: { limit: 1000, consumed: 10 }, hour: { limit: 6000, consumed: 4800 }, day: { limit: 50000, consumed: 100 } } } });
    await C.syncProviderNow(admin, meta, { key: "Apollo" });
    expect((await withPlatform(PLATFORM_ACTOR, (q) => providerHealth(q, "Apollo"))).rateLimitPct).toBe(80);
  });
});

describe("Apollo on the super admin console", () => {
  it("keeps the key encrypted, masked and audited, and lets only the super admin set it", async () => {
    const [k] = await db<{ last4: string; vault_ref: string }>("select k.last4, k.vault_ref from integrations.provider_keys k join integrations.providers p on p.id = k.provider_id where p.key = 'Apollo' order by k.created_at desc limit 1");
    expect(k.last4).toBe("W9xZ");
    const [v] = await db<{ ciphertext: string }>("select ciphertext from integrations.vault_secrets where ref = $1", [k.vault_ref]);
    expect(v.ciphertext).not.toContain(KEY.slice(0, 12));
    const [a] = await db<{ metadata: Record<string, string> }>("select metadata from platform.audit_log where action = 'key.connected' and metadata->>'field' = 'Apollo' order by at desc limit 1");
    expect(a.metadata).toMatchObject({ field: "Apollo", after: "••••W9xZ" });
    expect(JSON.stringify(await db("select * from platform.audit_log"))).not.toContain(KEY);
    expect(JSON.stringify(await db("select * from platform.events_outbox"))).not.toContain(KEY);

    await expect(C.setProviderKey(owner, meta, { key: "Apollo", secret: KEY, reason: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(C.syncProviderNow(owner, meta, { key: "Apollo" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(await C.setProviderKey(admin, meta, { key: "Apollo", secret: "short", reason: "x" })).toEqual({ ok: false, error: "That doesn’t look like a full key. Paste the whole key." });
    expect(await C.setProviderKey(admin, meta, { key: "Trigify", secret: KEY, reason: "x" })).toMatchObject({ ok: false });
    expect(await C.rotateKey(admin, meta, { key: "Apollo", reason: "x" })).toMatchObject({ ok: false });
  });

  it("replaces the key with a 24-hour overlap, and uses the new one", async () => {
    const next = "apollo_next_" + "n".repeat(20) + "Q7pL";
    expect(await C.setProviderKey(admin, meta, { key: "Apollo", secret: next, reason: "Rotation" })).toMatchObject({ ok: true });
    const keys = await db<{ last4: string; revoked_at: Date | null }>("select k.last4, k.revoked_at from integrations.provider_keys k join integrations.providers p on p.id = k.provider_id where p.key = 'Apollo' order by k.created_at desc limit 2");
    expect(keys[0]).toMatchObject({ last4: "Q7pL", revoked_at: null });
    expect(+keys[1].revoked_at! - Date.now()).toBeGreaterThan(23 * 3_600_000);
    await asRep((q) => P.findContacts(q, "org-new-key"));
    expect(calls.at(-1)!.headers["x-api-key"]).toBe(next);
    await C.setProviderKey(admin, meta, { key: "Apollo", secret: KEY, reason: "Back to the test key" });
  });

  it("refuses to call Apollo with no key in the vault", async () => {
    const id = await apolloId();
    await db("update integrations.provider_keys set revoked_at = now() - interval '1 second' where provider_id = $1 and revoked_at is null or (provider_id = $1 and revoked_at > now())", [id]);
    await expect(asRep((q) => P.findContacts(q, "org-x"))).rejects.toBeInstanceOf(P.ProviderUnavailable);
    expect(calls).toHaveLength(0);
    expect((await db<{ status: string }>("select status from integrations.providers where key = 'Apollo'"))[0].status).toBe("disconnected");
    await db("update admin.incidents set resolved_at = now() where title = 'Apollo rejected our key'");
    await C.setProviderKey(admin, meta, { key: "Apollo", secret: KEY, reason: "Restore" });
  });

  it("syncs the credit balance and rate-limit use, and shows real status, balance, last sync and errors", async () => {
    expect(await C.syncProviderNow(admin, meta, { key: "Apollo" })).toEqual({ ok: true, message: "Apollo synced. 8,412 credits" });
    const [p] = await db<{ credit_balance: number; credit_label: string; last_sync_at: Date }>("select credit_balance, credit_label, last_sync_at from integrations.providers where key = 'Apollo'");
    expect(p).toMatchObject({ credit_balance: 8412, credit_label: "8,412 credits" });
    fail("/mixed_people/api_search", { status: 500 }, { status: 500 }, { status: 500 });
    await expect(asRep((q) => P.findContacts(q, "org-bad"))).rejects.toBeInstanceOf(P.ProviderUnavailable);

    const h = await withPlatform(PLATFORM_ACTOR, (q) => providerHealth(q, "Apollo"));
    expect(h).toMatchObject({ live: true, rateLimitPct: 25, balance: { label: "8,412 credits", amount: 8412 }, lastSync: expect.stringMatching(/just now|min/i) });
    expect(h.errors24h).toBeGreaterThanOrEqual(3);
    expect(h.recentErrors[0]).toMatchObject({ error: "Apollo 500", tenantId: t });

    const card = (await withPlatform(PLATFORM_ACTOR, (q) => partners(q))).find((x) => x.key === "Apollo")!;
    expect(card).toMatchObject({ live: true, liveAdapter: true, mask: "••••W9xZ" });
    expect(card.health.recentErrors.find((e) => e.error === "Apollo 500")!.business).toMatch(/^Apollo Live/);
  });

  it("runs scheduled work: a sync for each live provider and cache retention, retried later on failure", async () => {
    await db("update integrations.jobs set status = 'done' where status = 'queued'");
    expect(await runScheduled()).toMatchObject({ done: 2, failed: 0 });
    expect(hits("/usage_stats/credit_usage_stats")).toBe(1);

    fail("/usage_stats/credit_usage_stats", { status: 401 });
    expect(await runScheduled()).toMatchObject({ failed: 1 });
    const [j] = await db<{ run_after: Date; last_error: string }>("select run_after, last_error from integrations.jobs where operation = 'sync' and status = 'queued'");
    expect(+j.run_after).toBeGreaterThan(Date.now()); // retried later, with backoff
    expect(j.last_error).toBe("Apollo 401");
    await db("update admin.incidents set resolved_at = now() where title = 'Apollo rejected our key'");
    await db("update integrations.jobs set status = 'done' where status = 'queued'");
  });

  it("reports a clear error when the live connection is off", async () => {
    process.env.APOLLO_ADAPTER = "off";
    try {
      expect(await syncProvider("Apollo")).toEqual({ ok: false, error: "Apollo isn’t switched on. Set APOLLO_ADAPTER=live first." });
      expect((await withPlatform(PLATFORM_ACTOR, (q) => providerHealth(q, "Apollo"))).live).toBe(false);
    } finally {
      process.env.APOLLO_ADAPTER = "live";
    }
  });
});

describe("the scheduler endpoint", () => {
  it("refuses a call without the right secret", async () => {
    const { POST } = await import("@/app/api/jobs/run/route");
    const before = process.env.JOBS_SECRET;
    process.env.JOBS_SECRET = "s".repeat(40);
    try {
      const call = (auth?: string) => POST(new Request("http://x/api/jobs/run", { method: "POST", headers: auth ? { authorization: auth } : {} }));
      expect((await call()).status).toBe(401);
      expect((await call("Bearer wrong")).status).toBe(401);
      expect((await call(`Bearer ${"s".repeat(39)}t`)).status).toBe(401);
      process.env.JOBS_SECRET = "short";
      expect((await call("Bearer short")).status).toBe(401); // a weak secret switches the endpoint off
    } finally {
      process.env.JOBS_SECRET = before;
    }
  });
});
