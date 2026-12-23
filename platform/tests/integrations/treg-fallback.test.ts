import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import * as P from "@/platform/integrations/prospects";
import * as I from "@/platform/integrations";
import * as S from "@/products/launch/sales";
import * as C from "@/platform/admin/commands";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { setLiveHttp } from "@/platform/integrations/live";
import { getAdapter, supports } from "@/platform/integrations/catalog";
import { setRuntimeClock } from "@/platform/integrations/runtime";
import { termsFor } from "@/platform/integrations/terms";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser, seedPriceBook } from "../../../tests/helpers/fixtures";

// These tests are about routing and calls, not the console's key check (platform/tests/integrations/key-check.test.ts covers that).
vi.mock("@/platform/integrations/key-check", async (orig) => ({ ...(await orig<typeof import("@/platform/integrations/key-check")>()), checkProviderKey: async () => ({ ok: true, note: "Key works" }) }));

/**
 * Treg as the third contact source on the route "Apollo → Lusha → treg", and the source of the company details Apollo
 * leaves out (head count, city, founded year). Recorded responses only: no network and no Treg credits. Fictional people.
 * The business never learns which provider answered, and every Treg call that cost us something is in the lookup ledger.
 */

// ---------- Recorded responses ----------
const ORGS = { organizations: [{ id: "5e66b6381e05b4008c8331b8", name: "Bright Smile Dental", website_url: "http://www.brightsmile.example", primary_domain: "brightsmile.example" }] };
const ORG_THIN = { organization: { id: "5e66b6381e05b4008c8331b8", name: "Bright Smile Dental", primary_domain: "brightsmile.example" } };
const PEOPLE = { people: [{ id: "64a7ff0cc4dfae00013df1a5", first_name: "Maria", last_name_obfuscated: "Lo***z", title: "Practice Manager", has_email: true }] };
const APOLLO_VERIFIED = { person: { id: "64a7ff0cc4dfae00013df1a5", first_name: "Maria", last_name: "Lopez", email: "maria.lopez@brightsmile.example", email_status: "verified" } };
const APOLLO_NO_EMAIL = { person: { id: "64a7ff0cc4dfae00013df1a5", first_name: "Maria", last_name: "Lopez", email: null, email_status: "unavailable",
  organization: { primary_domain: "brightsmile.example" } } };
const LUSHA_NONE = { results: [{ clientReferenceId: "1", error: { code: "NOT_FOUND" } }], billing: { creditsCharged: 0 } };
const TREG_EMAIL = { output: { email: "maria@brightsmile.example", first_name: "Maria", last_name: "Lopez", verified: true },
  _treg: { served_by: "hunter", domain_match: true, verification: { verdict: "valid", checked: true } } };
const TREG_MISS = { output: { email: null }, _treg: { tried: ["crawl4ai", "hunter"] } };
const TREG_PHONE = { output: { phone: "+15125550177", line_type: "mobile" }, _treg: { served_by: "blitzapi" } };
const TREG_COMPANY = { output: { name: "Bright Smile Dental", domain: "brightsmile.example", employees: "11-50", founded: 2009, location: "Austin, Texas" }, _treg: { served_by: "getleadsio" } };
const TREG_NEWS = { output: { articles: [{ title: "Bright Smile opens a second clinic", url: "https://news.example/bright", published_at: "2026-11-20" }] } };

// ---------- Fake transport for the three providers ----------
type Reply = { status: number; body?: unknown; micro?: number };
type Host = "apollo" | "lusha" | "treg";
type Call = { host: Host; path: string; body: Record<string, unknown> | null; headers: Record<string, string> };
let calls: Call[] = [];
let apollo: Record<string, Reply[]> = {};
let lusha: Reply[] = [];
let treg: Reply[] = [];
let apolloMatch: unknown = APOLLO_VERIFIED;
const http: Http = async (url, init) => {
  const host: Host = url.includes("lusha") ? "lusha" : url.includes("treg.to") ? "treg" : "apollo";
  const u = new URL(url);
  const path = u.pathname.replace(/^(\/api\/v1|\/v3)/, "");
  const body = init.body ? JSON.parse(init.body) : null;
  calls.push({ host, path, body, headers: init.headers });
  const r: Reply = host === "lusha" ? lusha.shift() ?? { status: 200, body: LUSHA_NONE }
    : host === "treg" ? treg.shift() ?? { status: 200, body: TREG_EMAIL, micro: 24500 }
    : apollo[path]?.shift() ?? { status: 200, body: path === "/mixed_companies/search" ? ORGS : path === "/mixed_people/api_search" ? PEOPLE : path === "/people/match" ? apolloMatch
      : path.startsWith("/organizations/") ? ORG_THIN : {} };
  const text = r.body === undefined ? "" : JSON.stringify(r.body);
  const headers: Record<string, string> = r.micro !== undefined ? { "x-treg-cost-micro": String(r.micro) } : {};
  return { status: r.status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, text: async () => text };
};
const hits = (host: Host, path?: string) => calls.filter((c) => c.host === host && (!path || c.path === path)).length;

// ---------- Fixtures ----------
const meta = { ip: "203.0.113.9", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
let t: string, other: string, rep: Actor, otherRep: Actor, admin: Actor;
const asRep = <T>(fn: Parameters<typeof withTenant<T>>[1], tenant = t, userId = rep.userId) => withTenant({ tenantId: tenant, userId, role: "sales" }, fn);
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const flags = { a: process.env.APOLLO_ADAPTER, l: process.env.LUSHA_ADAPTER, t: process.env.TREG_ADAPTER };
const MARIA_REF = "64a7ff0cc4dfae00013df1a5";
const CO_REF = "5e66b6381e05b4008c8331b8";
const WHO = { name: "Maria Lopez", companyName: "Bright Smile Dental", companyDomain: "brightsmile.example" };
const route = (tenant: string, con: string) => db(`insert into integrations.routing(tenant_id, choices, updated_at) values ($1, $2, now())
  on conflict (tenant_id) do update set choices = excluded.choices`, [tenant, JSON.stringify({ con })]);
let ledgerFrom = 0;
const ledger = (tenant = t) => db<{ operation: string; subject_ref: string; provider_key: string; served_from: string; cost_cents: number; credits_charged: number }>(
  "select operation, subject_ref, provider_key, served_from, cost_cents, credits_charged from integrations.lookup_ledger where tenant_id = $1 and id > $2 order by id", [tenant, ledgerFrom]);
const balance = async (tenant = t) => (await db<{ b: number }>("select coalesce(sum(delta),0)::int b from billing.credit_ledger where tenant_id = $1", [tenant]))[0].b;
const KEYS = ["Apollo", "Lusha", "treg"];

async function resetProviders() {
  await db(`update integrations.provider_state set breaker = 'closed', failures = 0, opened_at = null, window_start = now(), window_count = 0, throttled_until = null
    where provider_id in (select id from integrations.providers where key = any($1))`, [KEYS]);
  await db("update integrations.providers set status = 'connected', last_error = null, paused = false where key = any($1)", [KEYS]);
}
async function mariaContact(actor = rep): Promise<string> {
  const co = ok(await S.searchCompanies(actor, { industry: "Dental clinics", location: "Austin, TX" })).find((c) => c.name === "Bright Smile Dental")!;
  const d = ok(await S.companyDetail(actor, co.id))!;
  return d.people.find((p) => p.name.startsWith("Maria"))!.id;
}

beforeAll(async () => {
  await seedPriceBook();
  for (const k of KEYS) await db("insert into integrations.providers(key, display_name, category) values ($1,$1,'contacts') on conflict do nothing", [k]);
  t = await makeTenant(`Treg Fallback ${randomUUID().slice(0, 4)}`);
  other = await makeTenant(`Treg Other ${randomUUID().slice(0, 4)}`);
  for (const id of [t, other]) {
    await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 100, 'seed', 'opening')", [id]);
    await db("insert into billing.accounts(tenant_id) values ($1) on conflict do nothing", [id]);
  }
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  otherRep = { userId: await makeUser(other, "sales"), tenantId: other, role: "sales" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  process.env.APOLLO_ADAPTER = "live";
  process.env.LUSHA_ADAPTER = "live";
  process.env.TREG_ADAPTER = "live";
  setLiveHttp(http);
  for (const [key, secret] of [["Apollo", "apollo_live_" + "k".repeat(20) + "W9xZ"], ["Lusha", "lusha_live_" + "q".repeat(20) + "77ad"], ["treg", "tr_live_" + "z".repeat(24) + "0f3a"]]) {
    const r = await C.setProviderKey(admin, meta, { key, secret, reason: "Treg fallback test" });
    if (!r.ok) throw new Error(r.error);
  }
});
afterAll(async () => {
  process.env.APOLLO_ADAPTER = flags.a;
  process.env.LUSHA_ADAPTER = flags.l;
  process.env.TREG_ADAPTER = flags.t;
  setLiveHttp();
  setRuntimeClock();
  await resetProviders();
});
beforeEach(async () => {
  calls = []; apollo = {}; lusha = []; treg = []; apolloMatch = APOLLO_VERIFIED;
  ledgerFrom = Number((await db<{ n: string }>("select coalesce(max(id), 0) n from integrations.lookup_ledger"))[0].n);
  process.env.TREG_ADAPTER = "live";
  setRuntimeClock({ sleep: async () => {} });
  await resetProviders();
  for (const id of [t, other]) {
    await route(id, "Apollo → Lusha → treg");
    await asOwner("delete from integrations.records where tenant_id = $1", [id]);
    await asOwner("delete from integrations.query_cache where tenant_id = $1", [id]);
    await asOwner("delete from sales.contacts where tenant_id = $1", [id]);
    await asOwner("delete from sales.companies where tenant_id = $1", [id]);
  }
});
afterEach(() => setRuntimeClock());

describe("Treg in the registry and the route", () => {
  it("is registered behind its own flag, for contacts, company details and research only", () => {
    const d = getAdapter("treg")!;
    expect(d.flag).toBe("TREG_ADAPTER");
    expect(d.ownership).toBe("platform");
    expect(supports("treg", "data", "enrichContact")).toBe(true);
    for (const op of ["findCompanies", "findContacts", "enrichCompany", "getSignals"]) expect(supports("treg", "data", op)).toBe(false);
  });
  it("keeps Treg data per business only, re-checked after 90 days, never shared", () => {
    expect(termsFor("treg")).toMatchObject({ confirmed: false, cacheAllowed: true, shareAcrossBusinesses: false, contactReuseDays: 90 });
  });
  it("is the last contact source by default for a business with no saved route", async () => {
    await db("delete from integrations.routing where tenant_id = $1", [other]);
    expect((await asRep((q) => q.query<{ c: string }>("select integrations.route_for('con') c"), other, otherRep.userId)).rows[0].c).toBe("Apollo → Lusha → treg");
    expect((await asRep((q) => q.query<{ c: string }>("select integrations.route_for('sig') c"), other, otherRep.userId)).rows[0].c).toBe("TheirStack");
  });
});

describe("email lookups: Treg after Apollo and Lusha", () => {
  it("is never asked when Apollo has a verified email", async () => {
    expect(await asRep((q) => P.enrichContact(q, MARIA_REF, { credits: 2, who: WHO }))).toMatchObject({ verified: true, source: "apollo" });
    expect(hits("treg")).toBe(0);
    expect(hits("lusha")).toBe(0);
  });

  it("is asked when Apollo and Lusha both miss, and the business is charged once, on Treg's row", async () => {
    apolloMatch = APOLLO_NO_EMAIL;
    const id = await mariaContact();
    const before = await balance();
    const r = ok(await S.revealContact(rep, meta, { contactId: id }));
    expect(r).toMatchObject({ email: "maria@brightsmile.example", verified: true, charged: 2 });
    expect(await balance()).toBe(before - 2);
    expect(hits("lusha")).toBe(1);
    const tc = calls.find((c) => c.host === "treg" && c.path === "/call/treg.people.email.find")!;
    expect(tc.body).toEqual({ full_name: "Maria Lopez", domain: "brightsmile.example" });
    expect(tc.headers["X-Treg-Route-Exclude"]).toBe("apollo,lusha");
    const rows = (await ledger()).filter((x) => x.operation === "lookup");
    expect(rows.at(-1)).toMatchObject({ provider_key: "treg", served_from: "provider", cost_cents: 3, credits_charged: 2, subject_ref: MARIA_REF });
    expect(rows.filter((x) => x.credits_charged > 0)).toHaveLength(1);
  });

  it("charges nothing when Treg misses too, and still records what the misses cost us", async () => {
    apolloMatch = APOLLO_NO_EMAIL;
    treg = [{ status: 200, body: TREG_MISS, micro: 0 }];
    expect(await asRep((q) => P.enrichContact(q, MARIA_REF, { credits: 2, who: WHO }))).toMatchObject({ email: null, verified: false });
    expect((await ledger()).every((x) => x.credits_charged === 0)).toBe(true);
    expect((await ledger()).some((x) => x.provider_key === "treg")).toBe(false); // a free miss leaves no billing row
  });

  it("is used when Apollo and Lusha are both down", async () => {
    apollo["/people/match"] = [{ status: 503 }, { status: 503 }, { status: 503 }];
    lusha = [{ status: 503 }, { status: 503 }, { status: 503 }];
    expect(await asRep((q) => P.enrichContact(q, MARIA_REF, { credits: 2, who: WHO }))).toMatchObject({ email: "maria@brightsmile.example", verified: true, source: "treg" });
  });

  it("is never asked when switched off, or on a route without it", async () => {
    apolloMatch = APOLLO_NO_EMAIL;
    process.env.TREG_ADAPTER = "off";
    await asRep((q) => P.enrichContact(q, MARIA_REF, { credits: 2, who: WHO }));
    expect(hits("treg")).toBe(0);
    process.env.TREG_ADAPTER = "live";
    await route(t, "Apollo → Lusha");
    await asOwner("delete from integrations.records where tenant_id = $1", [t]);
    await asRep((q) => P.enrichContact(q, MARIA_REF, { credits: 2, who: WHO }));
    expect(hits("treg")).toBe(0);
  });

  it("never tells the business or the salesperson which provider answered", async () => {
    apolloMatch = APOLLO_NO_EMAIL;
    const id = await mariaContact();
    expect(JSON.stringify(await S.revealContact(rep, meta, { contactId: id }))).not.toMatch(/treg|hunter|lusha|apollo/i);
  });

  it("never writes the Treg token or a person's details into the call log or the jobs", async () => {
    apolloMatch = APOLLO_NO_EMAIL;
    treg = [{ status: 401, body: { detail: "bad token tr_live_zzzzzzzzzzzzzzzzzzzzzzzz0f3a for maria@brightsmile.example" } }];
    await asRep((q) => P.enrichContact(q, MARIA_REF, { credits: 2, who: WHO }));
    const rows = await db("select c.error, j.payload, j.last_error from integrations.provider_calls c left join integrations.jobs j on j.id = c.job_id where c.tenant_id = $1", [t]);
    expect(JSON.stringify(rows)).not.toMatch(/zzzzzzzz|lopez|maria/i);
  });
});

describe("phone reveals through Treg", () => {
  it("gets a number from Treg and charges the phone price once", async () => {
    await route(t, "treg only");
    treg = [{ status: 200, body: TREG_PHONE, micro: 1000 }];
    expect(await asRep((q) => P.revealPhone(q, MARIA_REF, { credits: 8, who: WHO }))).toMatchObject({ phone: "+15125550177", dnc: false });
    expect((await ledger()).filter((x) => x.operation === "phone")).toEqual([expect.objectContaining({ provider_key: "treg", cost_cents: 1, credits_charged: 8 })]);
  });
});

describe("company details Apollo leaves out", () => {
  it("fills head count, city and founded year from Treg the first time a company is opened, at our cost only", async () => {
    const co = ok(await S.searchCompanies(rep, { industry: "Dental clinics", location: "Austin, TX" })).find((c) => c.name === "Bright Smile Dental")!;
    const before = await balance();
    treg = [{ status: 200, body: TREG_COMPANY, micro: 900 }];
    const d = ok(await S.companyDetail(rep, co.id))!;
    expect(d.company).toMatchObject({ staff: 11, city: "Austin, Texas", founded: 2009, sizeBand: "11–50" });
    expect(JSON.stringify(d)).not.toMatch(/treg|getleadsio/i);
    const tc = calls.find((c) => c.host === "treg")!;
    expect(tc.path).toBe("/call/treg.companies.enrich");
    expect(tc.body).toEqual({ domain: "brightsmile.example" });
    expect((await ledger()).filter((x) => x.operation === "enrichCompany" && x.provider_key === "treg")).toEqual([
      expect.objectContaining({ subject_ref: CO_REF, cost_cents: 1, credits_charged: 0 })]);
    expect(await balance()).toBe(before);
  });

  it("doesn't call Treg when Apollo's details are already complete", async () => {
    apollo[`/organizations/${CO_REF}`] = [{ status: 200, body: { organization: { ...ORG_THIN.organization, estimated_num_employees: 34, city: "Austin", state: "Texas", founded_year: 2009 } } }];
    const r = await asRep((q) => I.data.enrichCompany(q, CO_REF));
    expect(r).toMatchObject({ staff: 34 });
    expect(hits("treg")).toBe(0);
  });

  it("still fills details from Treg when Apollo is down", async () => {
    await asRep((q) => I.data.enrichCompany(q, CO_REF)); // stores the thin Apollo record
    await asOwner("update integrations.records set retrieved_at = now() - interval '400 days' where tenant_id = $1", [t]);
    apollo[`/organizations/${CO_REF}`] = [{ status: 503 }, { status: 503 }, { status: 503 }];
    calls = [];
    treg = [{ status: 200, body: TREG_COMPANY, micro: 900 }];
    expect(await asRep((q) => I.data.enrichCompany(q, CO_REF))).toMatchObject({ staff: 11, city: "Austin, Texas" });
  });
});

describe("research: news, social posts and search trends", () => {
  it("returns plain rows, logs our cost under a hashed subject, and charges the business nothing", async () => {
    treg = [{ status: 200, body: TREG_NEWS, micro: 10000 }];
    const before = await balance();
    const rows = await asRep((q) => I.data.research(q, { kind: "news", domain: "brightsmile.example" }));
    expect(rows).toEqual([{ kind: "news", title: "Bright Smile opens a second clinic", url: "https://news.example/bright", at: "2026-11-20", value: null }]);
    const l = (await ledger()).filter((x) => x.operation === "research");
    expect(l).toEqual([expect.objectContaining({ provider_key: "treg", cost_cents: 1, credits_charged: 0 })]);
    expect(l[0].subject_ref).toMatch(/^[a-f0-9]{32}$/);
    expect(await balance()).toBe(before);
    expect(await db("select 1 from integrations.lookup_ledger where tenant_id = $1 and id > $2 and operation = 'research'", [other, ledgerFrom])).toHaveLength(0);
  });

  it("returns nothing and calls nobody when Treg isn't on", async () => {
    process.env.TREG_ADAPTER = "off";
    expect(await asRep((q) => I.data.research(q, { kind: "trends", keywords: ["dental implants"] }))).toEqual([]);
    expect(hits("treg")).toBe(0);
  });
});
