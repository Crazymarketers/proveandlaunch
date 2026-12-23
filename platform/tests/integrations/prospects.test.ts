import { describe, it, expect, beforeAll, afterEach } from "vitest";
import * as P from "@/platform/integrations/prospects";
import { setMockProspectsDown } from "@/platform/integrations/adapters/mock-prospects";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
let tenantId: string, userId: string;
const asRep = <T>(fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ tenantId, userId, role: "sales" }, fn);
const PROVIDERS = ["TheirStack", "Apollo", "Lusha", "treg", "ZeroBounce", "Telnyx", "OpenAI", "Claude"];

beforeAll(async () => {
  tenantId = await makeTenant("Prospect Co");
  userId = await makeUser(tenantId, "sales");
  for (const k of ["TheirStack", "Apollo"]) await db("insert into integrations.providers(key, display_name, category) values ($1,$1,'contacts') on conflict do nothing", [k]);
});
afterEach(() => setMockProspectsDown(false));

describe("prospect contract", () => {
  it("finds companies by industry, place, size and signals", async () => {
    const all = await asRep((q) => P.findCompanies(q, { industry: "Dental clinics", location: "TX" }));
    expect(all.map((c) => c.name)).toContain("Bright Smile Dental");
    expect(all.every((c) => c.industry === "Dental clinics")).toBe(true);
    const austin = await asRep((q) => P.findCompanies(q, { industry: "Dental clinics", location: "Austin, TX", size: "11–50", signals: ["expanding"] }));
    expect(austin.map((c) => c.name)).toEqual(["Bright Smile Dental"]);
    expect(await asRep((q) => P.findCompanies(q, { industry: "Med spas", keywords: "nothing like this" }))).toEqual([]);
  });

  it("never returns a provider name to a business", async () => {
    const hits = await asRep((q) => P.findCompanies(q, { industry: "Dental clinics" }));
    const people = await asRep((q) => P.findContacts(q, hits[0].ref));
    const revealed = await asRep((q) => P.enrichContact(q, people[0].ref, { credits: 2 }));
    const text = JSON.stringify([hits, people, revealed]);
    for (const name of PROVIDERS) expect(text).not.toContain(name);
  });

  it("masks contact details until enriched", async () => {
    const people = await asRep((q) => P.findContacts(q, "mk-c1"));
    expect(people.length).toBe(4);
    for (const p of people) { expect(p.emailMasked).toContain("•••"); expect(JSON.stringify(p)).not.toContain("maria.lopez@"); }
    expect(await asRep((q) => P.enrichContact(q, "mk-p1", { credits: 2 }))).toMatchObject({ email: "maria.lopez@brightsmile.example", verified: true });
    expect(await asRep((q) => P.enrichContact(q, "mk-p4", { credits: 2 }))).toEqual({ ref: "mk-p4", email: null, phone: null, verified: false, source: "demo", retrievedAt: expect.any(String), verifiedAt: null });
  });

  it("logs each call for the business, charging credits only when something verified came back", async () => {
    const before = (await db<{ n: number }>("select count(*)::int n from integrations.provider_calls where tenant_id = $1", [tenantId]))[0].n;
    await asRep((q) => P.enrichContact(q, "mk-p1", { credits: 2 }));
    await asRep((q) => P.enrichContact(q, "mk-p4", { credits: 2 }));
    const rows = await db<{ operation: string; credits: number; result: string; user_id: string; key: string }>(`select c.operation, c.credits, c.result, c.user_id, p.key
      from integrations.provider_calls c join integrations.providers p on p.id = c.provider_id where c.tenant_id = $1 order by c.id desc limit 2`, [tenantId]);
    expect(rows.length).toBe(2);
    expect((await db<{ n: number }>("select count(*)::int n from integrations.provider_calls where tenant_id = $1", [tenantId]))[0].n).toBe(before + 2);
    expect(rows.map((r) => [r.operation, r.credits])).toEqual([["lookup", 0], ["lookup", 2]]);
    expect(rows.every((r) => r.user_id === userId && r.key === "Apollo")).toBe(true);
  });

  it("keeps the call log and routing out of a business's reach", async () => {
    expect((await asRep((q) => q.query("select * from integrations.provider_calls"))).rows).toEqual([]);
    expect((await asRep((q) => q.query("select * from integrations.routing"))).rows).toEqual([]);
  });

  it("refuses filters outside the allowed lists", async () => {
    await expect(asRep((q) => P.findCompanies(q, { industry: "Banks" } as never))).rejects.toThrow();
    await expect(asRep((q) => P.findCompanies(q, { industry: "Dental clinics", signals: ["__proto__"] } as never))).rejects.toThrow();
    await expect(asRep((q) => P.findCompanies(q, { industry: "Dental clinics", keywords: "x".repeat(500) }))).rejects.toThrow();
  });

  it("reports an outage as ProviderUnavailable and logs the failed call", async () => {
    setMockProspectsDown(true);
    // The caller catches it inside its transaction (and shows "try again"), so the failed call stays logged.
    await asRep(async (q) => { await expect(P.findCompanies(q, { industry: "Software" })).rejects.toBeInstanceOf(P.ProviderUnavailable); });
    const last = (await db<{ operation: string; result: string }>("select operation, result from integrations.provider_calls where tenant_id = $1 order by id desc limit 1", [tenantId]))[0];
    expect(last).toEqual({ operation: "search", result: "error" });
  });
});
