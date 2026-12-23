import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as P from "@/platform/integrations/prospects";
import { DEFAULT_LIMITS, registerAdapter, unregisterAdapter } from "@/platform/integrations/catalog";
import { eraseSubjects, findStored } from "@/platform/integrations/store";
import { normaliseCompany } from "@/platform/integrations/models";
import { ProviderError } from "@/platform/integrations/errors";
import { TERMS } from "@/platform/integrations/terms";
import { setRuntimeClock } from "@/platform/integrations/runtime";
import { mockData } from "@/platform/integrations/adapters/mock-data";
import type { DataProvider } from "@/platform/integrations/ports";
import { hashSubject } from "@/platform/privacy";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

/** Cache-first: every record normalised into our model with source, retrieved and last verified; reused only where the provider's terms allow. */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
let t: string, other: string, rep: string, otherRep: string;
const as = <T>(fn: Parameters<typeof withTenant<T>>[1], tenant = t, user = rep) => withTenant({ tenantId: tenant, userId: user, role: "sales" }, fn);
let lookups = 0;
let down = false;
const email = () => `pat.${randomUUID().slice(0, 6)}@acme.example`;
let nextEmail = email();
const storeData: DataProvider = {
  ...mockData,
  async findCompanies() {
    if (down) throw new ProviderError("server", "503");
    return { value: [
      { ref: "sd-1", name: "Acme <b>Plumbing</b>\u0007", industry: "Software", city: "Austin, TX", staff: 12, sizeBand: "11–50", website: "acme.example", founded: 2010, revenueBand: null, locations: null, signals: [], peopleFound: 0 },
      { ref: "", name: "", industry: "Software" } as never,
    ], units: 1 };
  },
  async enrichContact(ref) {
    lookups++;
    if (down) throw new ProviderError("server", "503");
    return { value: { ref, email: nextEmail, phone: "+15125550100", verified: true, name: "Pat Doe" }, units: 1 };
  },
};
const termsBefore = TERMS.storedata;

beforeAll(async () => {
  registerAdapter({ key: "StoreData", version: "1.0.0", flag: null, ownership: "platform", ports: { data: () => storeData },
    limits: { ...DEFAULT_LIMITS, maxAttempts: 1, breakerAfter: 1000 }, creditCents: 7 });
  await db("insert into integrations.providers(key, display_name, category) values ('StoreData','StoreData','contacts') on conflict do nothing");
  t = await makeTenant(); other = await makeTenant();
  rep = await makeUser(t, "sales"); otherRep = await makeUser(other, "sales");
  for (const id of [t, other]) await db("insert into integrations.routing(tenant_id, choices) values ($1, $2)", [id, { con: "StoreData" }]);
});
afterAll(() => { unregisterAdapter("StoreData"); TERMS.storedata = termsBefore; setRuntimeClock(); });
beforeEach(async () => {
  lookups = 0; down = false; nextEmail = email();
  setRuntimeClock({ sleep: async () => {} });
  TERMS.storedata = { confirmed: true, cacheAllowed: true, shareAcrossBusinesses: false, searchReuseDays: 1, contactReuseDays: 90, companyReuseDays: 30, note: "test" };
  await db("delete from integrations.records where tenant_id = any($1)", [[t, other]]);
  await db("update integrations.provider_state set breaker = 'closed', failures = 0, opened_at = null, window_count = 0 where provider_id = (select id from integrations.providers where key = 'StoreData')");
});

describe("normalised store, cache first", () => {
  it("serves a fresh stored contact without calling a provider, and charges the same credits", async () => {
    const first = await as((q) => P.enrichContact(q, "c-1", { credits: 2 }));
    expect(lookups).toBe(1);
    const again = await as((q) => P.enrichContact(q, "c-1", { credits: 2 }));
    expect(lookups).toBe(1);
    expect(again).toMatchObject({ email: first!.email, verified: true });
    const rows = await db<{ served_from: string; cost_cents: number; credits_charged: number }>("select served_from, cost_cents, credits_charged from integrations.lookup_ledger where tenant_id = $1 order by id", [t]);
    expect(rows).toEqual([{ served_from: "provider", cost_cents: 7, credits_charged: 2 }, { served_from: "store", cost_cents: 0, credits_charged: 2 }]);
  });

  it("calls the provider again once a contact is older than 90 days", async () => {
    await as((q) => P.enrichContact(q, "c-2", { credits: 1 }));
    await db("update integrations.records set retrieved_at = now() - interval '91 days', last_verified_at = now() - interval '91 days' where tenant_id = $1", [t]);
    await as((q) => P.enrichContact(q, "c-2", { credits: 1 }));
    expect(lookups).toBe(2);
  });

  it("serves the stored record, with its real last-verified date, when every provider is down", async () => {
    await as((q) => P.enrichContact(q, "c-3", { credits: 1 }));
    await db("update integrations.records set retrieved_at = now() - interval '200 days', last_verified_at = '2026-05-01T00:00:00Z' where tenant_id = $1", [t]);
    down = true;
    const r = await as((q) => P.enrichContact(q, "c-3", { credits: 1 }));
    expect(r?.verifiedAt?.slice(0, 10)).toBe("2026-05-01");
    const last = await db<{ served_from: string; cost_cents: number }>("select served_from, cost_cents from integrations.lookup_ledger where tenant_id = $1 order by id desc limit 1", [t]);
    expect(last[0]).toEqual({ served_from: "store", cost_cents: 0 });
  });

  it("never stores data from a provider whose terms don't allow it", async () => {
    TERMS.storedata = { ...TERMS.storedata, cacheAllowed: false };
    await as((q) => P.enrichContact(q, "c-4", { credits: 1 }));
    await as((q) => P.findCompanies(q, { industry: "Software" }));
    expect(await db("select 1 from integrations.records where tenant_id = $1", [t])).toEqual([]);
    await as((q) => P.enrichContact(q, "c-4", { credits: 1 }));
    expect(lookups).toBe(2);
  });

  it("keeps one business's stored records from another", async () => {
    await as((q) => P.enrichContact(q, "c-5", { credits: 1 }));
    expect(await as(async (q) => (await q.query("select count(*)::int n from integrations.records")).rows[0].n, other, otherRep)).toBe(0);
    expect(await as((q) => findStored(q, "contact", "c-5", 90), other, otherRep)).toBeNull();
    await as((q) => P.enrichContact(q, "c-5", { credits: 1 }), other, otherRep);
    expect(lookups).toBe(2); // the other business pays for its own lookup
  });

  it("records source, retrieved and last verified on every company and contact", async () => {
    await as((q) => P.findCompanies(q, { industry: "Software" }));
    await as((q) => P.enrichContact(q, "c-6", { credits: 1 }));
    const rows = await db<{ kind: string; source: string; retrieved_at: Date | null; last_verified_at: Date | null }>(
      "select kind, source, retrieved_at, last_verified_at from integrations.records where tenant_id = $1 order by kind", [t]);
    expect(rows.map((r) => [r.kind, r.source])).toEqual([["company", "storedata"], ["contact", "storedata"]]);
    expect(rows.every((r) => r.retrieved_at && r.last_verified_at)).toBe(true);
  });

  it("rejects provider data that fails the model, and strips markup from text", async () => {
    const hits = await as((q) => P.findCompanies(q, { industry: "Software" }));
    expect(hits.map((h) => h.name)).toEqual(["Acme Plumbing"]);
    expect(() => normaliseCompany({ ref: "x" }, "storedata")).toThrow();
  });

  it("erases a person's stored records on a deletion request", async () => {
    await as((q) => P.enrichContact(q, "c-7", { credits: 1 }));
    const n = await withPlatform(PLATFORM_ACTOR, (q) => eraseSubjects(q, [hashSubject("email", nextEmail)]));
    expect(n).toBe(1);
    expect(await db("select 1 from integrations.records where tenant_id = $1 and kind = 'contact'", [t])).toEqual([]);
  });
});
