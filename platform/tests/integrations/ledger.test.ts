import { describe, it, expect, beforeAll } from "vitest";
import { costByProvider, recordLookup, usageForTenant } from "@/platform/integrations/ledger";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

/** One row per billable lookup: what, which provider, what it cost us, what the business was charged. Append-only. */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
let t: string, other: string, rep: string, otherRep: string;
const as = <T>(fn: Parameters<typeof withTenant<T>>[1], tenant = t, user = rep) => withTenant({ tenantId: tenant, userId: user, role: "sales" }, fn);
const from = new Date(Date.now() - 3600_000), to = new Date(Date.now() + 3600_000);

beforeAll(async () => {
  t = await makeTenant(); other = await makeTenant();
  rep = await makeUser(t, "sales"); otherRep = await makeUser(other, "sales");
});

describe("lookup ledger", () => {
  it("writes one row per billable lookup with provider, cost to us and credits charged", async () => {
    await as((q) => recordLookup(q, { operation: "lookup", subjectRef: "c-9", providerKey: "LedgerProv", servedFrom: "provider", costCents: 7, creditsCharged: 2 }));
    const [row] = await db("select tenant_id, user_id, operation, subject_ref, provider_key, served_from, cost_cents, credits_charged from integrations.lookup_ledger where tenant_id = $1", [t]);
    expect(row).toEqual({ tenant_id: t, user_id: rep, operation: "lookup", subject_ref: "c-9", provider_key: "LedgerProv", served_from: "provider", cost_cents: 7, credits_charged: 2 });
  });

  it("can't be edited or deleted by the app", async () => {
    await expect(as((q) => q.query("update integrations.lookup_ledger set credits_charged = 0"))).rejects.toThrow(/permission denied/);
    await expect(as((q) => q.query("delete from integrations.lookup_ledger"))).rejects.toThrow(/permission denied/);
  });

  it("keeps each business's ledger to itself", async () => {
    await expect(as((q) => recordLookup(q, { operation: "lookup", subjectRef: "x", providerKey: "LedgerProv", servedFrom: "provider", costCents: 1, creditsCharged: 1 }), other, otherRep)).resolves.toBeUndefined();
    expect(await as(async (q) => (await q.query("select count(*)::int n from integrations.lookup_ledger")).rows[0].n, other, otherRep)).toBe(1);
    await expect(as((q) => q.query("insert into integrations.lookup_ledger(tenant_id, operation, subject_ref, provider_key, served_from, cost_cents, credits_charged) values ($1,'lookup','x','LedgerProv','provider',0,0)", [t]), other, otherRep))
      .rejects.toThrow(/row-level security/);
  });

  it("shows businesses their usage without provider names, and the console cost by provider", async () => {
    await as((q) => recordLookup(q, { operation: "lookup", subjectRef: "c-10", providerKey: "LedgerProv", servedFrom: "store", costCents: 0, creditsCharged: 2 }));
    const usage = await as((q) => usageForTenant(q, from, to));
    expect(usage).toEqual([{ operation: "lookup", lookups: 2, credits: 4 }]);
    expect(JSON.stringify(usage)).not.toContain("LedgerProv");
    const cost = await withPlatform(PLATFORM_ACTOR, (q) => costByProvider(q, from, to));
    expect(cost.find((c) => c.providerKey === "LedgerProv")).toMatchObject({ lookups: 3, costCents: 8, credits: 5 });
  });

  it("refuses negative amounts", async () => {
    await expect(as((q) => recordLookup(q, { operation: "lookup", subjectRef: "x", providerKey: "LedgerProv", servedFrom: "provider", costCents: -1, creditsCharged: 0 }))).rejects.toThrow();
  });
});
