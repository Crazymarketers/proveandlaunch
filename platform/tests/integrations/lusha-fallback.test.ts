import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import * as P from "@/platform/integrations/prospects";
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
 * Lusha as the backup contact source on the route "Apollo → Lusha": tried when Apollo has no verified email (or no
 * phone, for a phone reveal), and when Apollo fails, is paused or has its breaker open. Recorded responses only, no
 * network, fictional people. The business never learns which provider answered.
 */

// ---------- Recorded responses ----------
const ORGS = { organizations: [{ id: "5e66b6381e05b4008c8331b8", name: "Bright Smile Dental", website_url: "http://www.brightsmile.example", primary_domain: "brightsmile.example",
  founded_year: 2009, estimated_num_employees: 34, city: "Austin", state: "Texas" }] };
const PEOPLE = { people: [{ id: "64a7ff0cc4dfae00013df1a5", first_name: "Maria", last_name_obfuscated: "Lo***z", title: "Practice Manager", has_email: true, has_direct_phone: "Yes" }] };
const APOLLO_VERIFIED = { person: { id: "64a7ff0cc4dfae00013df1a5", first_name: "Maria", last_name: "Lopez", email: "maria.lopez@brightsmile.example", email_status: "verified" } };
const APOLLO_NO_EMAIL = { person: { id: "64a7ff0cc4dfae00013df1a5", first_name: "Maria", last_name: "Lopez", email: null, email_status: "unavailable",
  contact: { phone_numbers: [{ sanitized_number: "+15125550142" }] } } };
const APOLLO_NOBODY = { person: null };
const LUSHA_MARIA = { results: [{ clientReferenceId: "1", id: "4389064704", fullName: "Maria Lopez",
  emails: [{ email: "m.lopez@brightsmile.example", type: "work", confidence: "A+" }],
  phones: [{ number: "+15125550199", type: "mobile", doNotCall: false }], company: { domain: "brightsmile.example" } }], billing: { creditsCharged: 2 } };
const LUSHA_DNC = { results: [{ ...LUSHA_MARIA.results[0], phones: [{ number: "+15125550100", type: "mobile", doNotCall: true }] }], billing: { creditsCharged: 6 } };
const LUSHA_NONE = { results: [{ clientReferenceId: "1", error: { code: "NOT_FOUND" } }], billing: { creditsCharged: 0 } };

// ---------- Fake transport for both providers ----------
type Reply = { status: number; body?: unknown };
type Call = { host: "apollo" | "lusha"; path: string; body: Record<string, unknown> | null; headers: Record<string, string> };
let calls: Call[] = [];
let apollo: Record<string, Reply[]> = {};
let lusha: Reply[] = [];
let apolloMatch: unknown = APOLLO_VERIFIED;
const http: Http = async (url, init) => {
  const host = url.includes("lusha") ? "lusha" : "apollo";
  const u = new URL(url);
  const path = u.pathname.replace(/^(\/api\/v1|\/v3)/, "");
  const query = Object.fromEntries(u.searchParams); // Apollo's people/match takes its parameters in the query string
  const body = init.body ? JSON.parse(init.body) : Object.keys(query).length ? {} : null;
  calls.push({ host, path, body: body && Object.keys(query).length ? { ...body, ...query } : body, headers: init.headers });
  const r: Reply = host === "lusha"
    ? lusha.shift() ?? { status: 200, body: LUSHA_MARIA }
    : apollo[path]?.shift() ?? { status: 200, body: path === "/mixed_companies/search" ? ORGS : path === "/mixed_people/api_search" ? PEOPLE : path === "/people/match" ? apolloMatch : {} };
  const text = r.body === undefined ? "" : JSON.stringify(r.body);
  return { status: r.status, headers: { get: () => null }, text: async () => text };
};
const hits = (host: "apollo" | "lusha", path?: string) => calls.filter((c) => c.host === host && (!path || c.path === path)).length;

// ---------- Fixtures ----------
const meta = { ip: "203.0.113.9", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
let t: string, other: string, rep: Actor, otherRep: Actor, admin: Actor;
const asRep = <T>(fn: Parameters<typeof withTenant<T>>[1], tenant = t, userId = rep.userId) => withTenant({ tenantId: tenant, userId, role: "sales" }, fn);
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const flags = { a: process.env.APOLLO_ADAPTER, l: process.env.LUSHA_ADAPTER };
const MARIA_REF = "64a7ff0cc4dfae00013df1a5";
const WHO = { name: "Maria Lopez", companyName: "Bright Smile Dental", companyDomain: "brightsmile.example" };
const route = (tenant: string, con: string) => db(`insert into integrations.routing(tenant_id, choices, updated_at) values ($1, $2, now())
  on conflict (tenant_id) do update set choices = excluded.choices`, [tenant, JSON.stringify({ con })]);
let ledgerFrom = 0;
/** This test's lookup-ledger rows for the business, oldest first. */
const ledger = (tenant = t) => db<{ operation: string; provider_key: string; served_from: string; cost_cents: number; credits_charged: number }>(
  "select operation, provider_key, served_from, cost_cents, credits_charged from integrations.lookup_ledger where tenant_id = $1 and id > $2 order by id", [tenant, ledgerFrom]);
const balance = async (tenant = t) => (await db<{ b: number }>("select coalesce(sum(delta),0)::int b from billing.credit_ledger where tenant_id = $1", [tenant]))[0].b;

async function resetProviders() {
  await db(`update integrations.provider_state set breaker = 'closed', failures = 0, opened_at = null, window_start = now(), window_count = 0, throttled_until = null
    where provider_id in (select id from integrations.providers where key in ('Apollo','Lusha'))`);
  await db("update integrations.providers set status = 'connected', last_error = null, paused = false where key in ('Apollo','Lusha')");
}
/** A fresh sales contact for Maria at Bright Smile, found through the Apollo search, for this business. */
async function mariaContact(actor = rep): Promise<string> {
  const co = ok(await S.searchCompanies(actor, { industry: "Dental clinics", location: "Austin, TX" })).find((c) => c.name === "Bright Smile Dental")!;
  const d = ok(await S.companyDetail(actor, co.id))!;
  return d.people.find((p) => p.name.startsWith("Maria"))!.id;
}

beforeAll(async () => {
  await seedPriceBook();
  for (const k of ["Apollo", "Lusha"]) await db("insert into integrations.providers(key, display_name, category) values ($1,$1,'contacts') on conflict do nothing", [k]);
  t = await makeTenant(`Lusha Backup ${randomUUID().slice(0, 4)}`);
  other = await makeTenant(`Lusha Other ${randomUUID().slice(0, 4)}`);
  for (const id of [t, other]) {
    await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 100, 'seed', 'opening')", [id]);
    await db("insert into billing.accounts(tenant_id) values ($1) on conflict do nothing", [id]);
  }
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  otherRep = { userId: await makeUser(other, "sales"), tenantId: other, role: "sales" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  process.env.APOLLO_ADAPTER = "live";
  process.env.LUSHA_ADAPTER = "live";
  setLiveHttp(http);
  for (const [key, secret] of [["Apollo", "apollo_live_" + "k".repeat(20) + "W9xZ"], ["Lusha", "lusha_live_" + "q".repeat(20) + "77ad"]]) {
    const r = await C.setProviderKey(admin, meta, { key, secret, reason: "Backup source test" });
    if (!r.ok) throw new Error(r.error);
  }
});
afterAll(async () => {
  process.env.APOLLO_ADAPTER = flags.a;
  process.env.LUSHA_ADAPTER = flags.l;
  setLiveHttp();
  setRuntimeClock();
  await resetProviders();
});
beforeEach(async () => {
  calls = []; apollo = {}; lusha = []; apolloMatch = APOLLO_VERIFIED;
  ledgerFrom = Number((await db<{ n: string }>("select coalesce(max(id), 0) n from integrations.lookup_ledger"))[0].n);
  process.env.LUSHA_ADAPTER = "live";
  setRuntimeClock({ sleep: async () => {} });
  await resetProviders();
  for (const id of [t, other]) {
    await route(id, "Apollo → Lusha");
    await asOwner("delete from integrations.records where tenant_id = $1", [id]);
    await asOwner("delete from integrations.query_cache where tenant_id = $1", [id]);
    await asOwner("delete from sales.contacts where tenant_id = $1", [id]);
    await asOwner("delete from sales.companies where tenant_id = $1", [id]);
  }
});
afterEach(() => setRuntimeClock());

describe("Lusha in the registry", () => {
  it("is registered behind its own flag, as a contacts-only backup", () => {
    const d = getAdapter("Lusha")!;
    expect(d.flag).toBe("LUSHA_ADAPTER");
    expect(supports("Lusha", "data", "enrichContact")).toBe(true);
    for (const op of ["findCompanies", "findContacts", "enrichCompany", "getSignals"]) expect(supports("Lusha", "data", op)).toBe(false);
  });
  it("keeps Lusha data per business only, re-checked after 90 days, never shared", () => {
    expect(termsFor("lusha")).toMatchObject({ confirmed: false, cacheAllowed: true, shareAcrossBusinesses: false, contactReuseDays: 90 });
  });
});

describe("email lookups: Lusha fills Apollo's gaps", () => {
  it("never calls Lusha when Apollo has a verified email", async () => {
    const r = await asRep((q) => P.enrichContact(q, MARIA_REF, { credits: 2, who: WHO }));
    expect(r).toMatchObject({ email: "maria.lopez@brightsmile.example", verified: true, source: "apollo" });
    expect(hits("lusha")).toBe(0);
  });

  it("asks Lusha by name and company when Apollo has no email, and charges the business once", async () => {
    apolloMatch = APOLLO_NO_EMAIL;
    const id = await mariaContact();
    const before = await balance();
    const r = ok(await S.revealContact(rep, meta, { contactId: id }));
    // A phone is its own reveal with its own price, so the email reveal never returns one.
    expect(r).toMatchObject({ email: "m.lopez@brightsmile.example", phone: null, verified: true, charged: 2 });
    expect(await balance()).toBe(before - 2);
    const l = calls.find((c) => c.host === "lusha")!;
    expect(l.path).toBe("/contacts/search-and-enrich");
    expect(l.body).toEqual({ contacts: [{ clientReferenceId: "1", firstName: "Maria", lastName: "Lopez", companyDomain: "brightsmile.example", companyName: "Bright Smile Dental" }], reveal: ["emails"] });
    // Our cost for both providers is recorded; the business's credits go on the one that answered.
    const rows = (await ledger()).filter((x) => x.operation === "lookup");
    expect(rows.map((x) => [x.provider_key, x.credits_charged])).toEqual([["Apollo", 0], ["Lusha", 2]]);
    expect(rows.every((x) => x.cost_cents > 0)).toBe(true);
  });

  it("uses Lusha when Apollo's breaker is open or Apollo is paused, without calling Apollo", async () => {
    await db("update integrations.provider_state set breaker = 'open', opened_at = now() where provider_id = (select id from integrations.providers where key = 'Apollo')");
    expect(await asRep((q) => P.enrichContact(q, MARIA_REF, { credits: 2, who: WHO }))).toMatchObject({ email: "m.lopez@brightsmile.example", source: "lusha" });
    expect(hits("apollo")).toBe(0);
    await resetProviders();
    await asOwner("delete from integrations.records where tenant_id = $1", [t]);
    await db("update integrations.providers set paused = true where key = 'Apollo'");
    calls = [];
    expect(await asRep((q) => P.enrichContact(q, MARIA_REF, { credits: 2, who: WHO }))).toMatchObject({ email: "m.lopez@brightsmile.example" });
    expect(hits("apollo")).toBe(0);
  });

  it("uses Lusha when Apollo keeps failing", async () => {
    apollo["/people/match"] = [{ status: 503 }, { status: 503 }, { status: 503 }];
    expect(await asRep((q) => P.enrichContact(q, MARIA_REF, { credits: 2, who: WHO }))).toMatchObject({ email: "m.lopez@brightsmile.example", verified: true });
    expect(hits("apollo", "/people/match")).toBe(3);
    expect(hits("lusha")).toBe(1);
  });

  it("charges nothing when neither provider has a verified email", async () => {
    apolloMatch = APOLLO_NOBODY;
    lusha = [{ status: 200, body: LUSHA_NONE }];
    const id = await mariaContact();
    const before = await balance();
    expect(ok(await S.revealContact(rep, meta, { contactId: id }))).toMatchObject({ email: null, verified: false, charged: 0 });
    expect(await balance()).toBe(before);
    expect((await ledger()).every((x) => x.credits_charged === 0)).toBe(true);
  });

  it("doesn't ask Lusha without enough to identify the person, and spends nothing there", async () => {
    apolloMatch = APOLLO_NOBODY;
    expect(await asRep((q) => P.enrichContact(q, MARIA_REF, { credits: 2 }))).toBeNull();
    // Only a shortened last name from the people search, and Apollo can't say more: not enough to be sure who it is.
    expect(await asRep((q) => P.enrichContact(q, MARIA_REF, { credits: 2, who: { ...WHO, name: "Maria Lo***z" } }))).toBeNull();
    expect(hits("lusha")).toBe(0);
  });

  it("never asks Lusha on an 'Apollo only' route, or when Lusha is switched off", async () => {
    apolloMatch = APOLLO_NO_EMAIL;
    await route(t, "Apollo only");
    await asRep((q) => P.enrichContact(q, MARIA_REF, { credits: 2, who: WHO }));
    expect(hits("lusha")).toBe(0);
    await route(t, "Apollo → Lusha");
    await asOwner("delete from integrations.records where tenant_id = $1", [t]);
    process.env.LUSHA_ADAPTER = "off";
    await asRep((q) => P.enrichContact(q, MARIA_REF, { credits: 2, who: WHO }));
    expect(hits("lusha")).toBe(0);
  });

  it("serves a repeat lookup from this business's store, and never from another business's", async () => {
    apolloMatch = APOLLO_NO_EMAIL;
    await asRep((q) => P.enrichContact(q, MARIA_REF, { credits: 2, who: WHO }));
    calls = [];
    expect(await asRep((q) => P.enrichContact(q, MARIA_REF, { credits: 2, who: WHO }))).toMatchObject({ email: "m.lopez@brightsmile.example" });
    expect(calls).toHaveLength(0);
    expect(await asRep((q) => q.query("select 1 from integrations.records where source = 'lusha'"), other, otherRep.userId).then((r) => r.rowCount)).toBe(0);
    await asRep((q) => P.enrichContact(q, MARIA_REF, { credits: 2, who: WHO }), other, otherRep.userId);
    expect(hits("lusha")).toBe(1); // the other business pays for its own lookup
  });

  it("never tells the business or the salesperson which provider answered", async () => {
    apolloMatch = APOLLO_NO_EMAIL;
    const id = await mariaContact();
    const r = await S.revealContact(rep, meta, { contactId: id });
    expect(JSON.stringify(r)).not.toMatch(/lusha|apollo/i);
  });

  it("never writes the Lusha key or a person's details into the call log or the jobs", async () => {
    apolloMatch = APOLLO_NO_EMAIL;
    lusha = [{ status: 401, body: { statusCode: 401, message: "Invalid key lusha_live_qqqqqqqqqqqqqqqqqqqq77ad for m.lopez@brightsmile.example" } }];
    await asRep((q) => P.enrichContact(q, MARIA_REF, { credits: 2, who: WHO }));
    const rows = await db("select c.error, j.payload, j.last_error from integrations.provider_calls c left join integrations.jobs j on j.id = c.job_id where c.tenant_id = $1", [t]);
    expect(JSON.stringify(rows)).not.toMatch(/qqqqqqqq|lopez|Maria/i);
  });
});

describe("phone reveals: their own price, charged only when a number comes back", () => {
  it("gets the number from Lusha when the first provider has no phone reveal, and charges the phone price", async () => {
    const r = await asRep((q) => P.revealPhone(q, MARIA_REF, { credits: 8, who: WHO }));
    expect(r).toMatchObject({ phone: "+15125550199", dnc: false });
    expect(calls.find((c) => c.host === "lusha")!.body!.reveal).toEqual(["phones"]);
    const rows = (await ledger()).filter((x) => x.operation === "phone");
    expect(rows).toEqual([expect.objectContaining({ provider_key: "Lusha", served_from: "provider", credits_charged: 8 })]);
  });
  // Pricing review 2026-12-05: a do-not-call number is billed to us, so it is charged (and marked); no number is free.
  it("charges for a number on a do-not-call list, and nothing when no number comes back", async () => {
    lusha = [{ status: 200, body: LUSHA_DNC }, { status: 200, body: LUSHA_NONE }];
    expect(await asRep((q) => P.revealPhone(q, MARIA_REF, { credits: 8, who: WHO }))).toMatchObject({ phone: "+15125550100", dnc: true });
    expect(await asRep((q) => P.revealPhone(q, MARIA_REF, { credits: 8, who: WHO }))).toBeNull();
    expect((await ledger()).filter((x) => x.operation === "phone").map((x) => x.credits_charged)).toEqual([8]);
  });
  it("says the data is unavailable when every phone source is down, and charges nothing", async () => {
    apollo["/people/match"] = [{ status: 503 }, { status: 503 }, { status: 503 }];
    lusha = [{ status: 503 }, { status: 503 }, { status: 503 }];
    await expect(asRep((q) => P.revealPhone(q, MARIA_REF, { credits: 8, who: WHO }))).rejects.toThrow(P.ProviderUnavailable);
    expect((await ledger()).filter((x) => x.operation === "phone")).toHaveLength(0);
  });
  it("continues down the route after a provider whose late answer found nothing", async () => {
    expect(await asRep((q) => P.revealPhone(q, MARIA_REF, { credits: 8, who: WHO, after: "Lusha" }))).toBeNull();
    expect(hits("lusha")).toBe(0);
  });
});
