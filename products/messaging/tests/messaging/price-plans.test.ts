import { describe, it, expect, beforeAll } from "vitest";
import { randomBytes } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * Shared price plans (step 10d, "Packages" in sms/design/lessons-from-current-platform.md): many businesses share one
 * plan's prices, a business's own price overrides its plan, and the platform's price covers the rest. Only the super
 * admin makes plans, prices them and moves businesses between them, and every move is audited.
 */

const meta = { ip: "203.0.113.13", userAgent: "vitest price plans" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);

let t: string, u: string, owner: Actor, other: Actor, admin: Actor, plan: string, name: string;
const price = (a: Actor, network = "mtn", cls: "otp" | "transactional" | "marketing" = "marketing") => M.priceFor(a, { country: "ZM", network, class: cls });

beforeAll(async () => {
  t = await makeTenant(); u = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, u], JSON.stringify(SMS)]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
  other = { userId: await makeUser(u, "owner"), tenantId: u, role: "owner", products: SMS };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  name = `Reseller ${randomBytes(3).toString("hex")}`;
  // The platform's price for Zambia, for businesses on no plan and for anything a plan leaves out.
  ok(await M.publishRate(admin, meta, { country: "ZM", network: "*", class: "*", priceUcr: 3_000_000 }));
});

describe("shared price plans", () => {
  it("are made and priced by the super admin only, with unique live names", async () => {
    await expect(M.savePricePlan(owner, meta, { name: "Mine" })).rejects.toThrow(ForbiddenError);
    plan = ok(await M.savePricePlan(admin, meta, { name, note: "Bulk senders" })).id;
    expect((await M.savePricePlan(admin, meta, { name: name.toUpperCase() })).ok).toBe(false);
    ok(await M.publishRate(admin, meta, { planId: plan, country: "ZM", network: "mtn", class: "marketing", priceUcr: 1_500_000 }));
    ok(await M.publishRate(admin, meta, { planId: plan, country: "ZM", network: "*", class: "*", priceUcr: 2_000_000 }));
    expect((await M.publishRate(admin, meta, { planId: plan, tenantId: t, country: "ZM", network: "*", class: "*", priceUcr: 1 })).ok).toBe(false);
    await expect(M.publishRate(owner, meta, { planId: plan, country: "ZM", network: "*", class: "*", priceUcr: 1 })).rejects.toThrow(ForbiddenError);
    // A price can't start in the past; one that starts later shows as scheduled before it charges anyone.
    expect((await M.publishRate(admin, meta, { planId: plan, country: "ZM", network: "glo", class: "*", priceUcr: 1, startsAt: new Date(Date.now() - 3_600_000) })).ok).toBe(false);
    ok(await M.publishRate(admin, meta, { planId: plan, country: "ZM", network: "glo", class: "*", priceUcr: 1_800_000, startsAt: new Date(Date.now() + 86_400_000) }));
    const lines = ok(await M.pricePlanPrices(admin, { planId: plan }));
    expect(lines.map((l) => [l.network, l.scheduled])).toEqual([["*", false], ["glo", true], ["mtn", false]]);
    expect((await db("select 1 from platform.audit_log where action = 'sms.price_plan_created' and target_id = $1", [plan])).length).toBe(1);
  });

  it("set what a business on the plan pays, under its own overrides and over the platform's price", async () => {
    expect(await price(owner)).toBe(3_000_000);
    await expect(M.setBusinessPricePlan(owner, meta, { tenantId: t, planId: plan })).rejects.toThrow(ForbiddenError);
    ok(await M.setBusinessPricePlan(admin, meta, { tenantId: t, planId: plan }));
    expect(await price(owner)).toBe(1_500_000);
    expect(await price(owner, "airtel")).toBe(2_000_000);
    // Another business on no plan still pays the platform's price.
    expect(await price(other)).toBe(3_000_000);
    // A business's own price is an override: it wins over its plan, whatever the detail.
    ok(await M.publishRate(admin, meta, { tenantId: t, country: "ZM", network: "*", class: "transactional", priceUcr: 2_500_000 }));
    expect(await price(owner, "mtn", "transactional")).toBe(2_500_000);
    expect(await price(owner)).toBe(1_500_000);
    const [a] = await db<{ metadata: { was: string | null; now: string } }>(
      "select metadata from platform.audit_log where action = 'sms.price_plan_assigned' and tenant_id = $1", [t]);
    expect(a.metadata).toEqual({ was: null, now: plan });
    expect((await M.listPricePlans(admin)).find((p) => p.id === plan)).toMatchObject({ businesses: 1, lines: 3, archived: false });
    // Two lines for the same thing from the same moment: the later one added wins, in the database and the gateway (S-125).
    const at = new Date(Date.now() + 1_000);
    await db("insert into messaging.rate_cards(plan_id, country, network, class, price_ucr, starts_at) values ($1, 'ZM', 'airtel', 'otp', 900000, $2)", [plan, at]);
    await db("insert into messaging.rate_cards(plan_id, country, network, class, price_ucr, starts_at) values ($1, 'ZM', 'airtel', 'otp', 950000, $2)", [plan, at]);
    await new Promise((r) => setTimeout(r, 1_100));
    expect(await price(owner, "airtel", "otp")).toBe(950_000);
    expect((await M.setBusinessPricePlan(admin, meta, { tenantId: "00000000-0000-4000-8000-000000000000", planId: plan })).ok).toBe(false);
  });

  it("can't be retired while a business is on them, and a retired plan takes no businesses or prices", async () => {
    expect((await M.retirePricePlan(admin, meta, { planId: plan, retire: true })).ok).toBe(false);
    ok(await M.setBusinessPricePlan(admin, meta, { tenantId: t, planId: null }));
    expect(await price(owner)).toBe(3_000_000);
    ok(await M.retirePricePlan(admin, meta, { planId: plan, retire: true }));
    expect((await M.setBusinessPricePlan(admin, meta, { tenantId: t, planId: plan })).ok).toBe(false);
    expect((await M.publishRate(admin, meta, { planId: plan, country: "ZM", network: "*", class: "*", priceUcr: 1 })).ok).toBe(false);
    // Its name is free again for a new plan; bringing the old one back then waits for a rename.
    const again = ok(await M.savePricePlan(admin, meta, { name })).id;
    expect((await M.retirePricePlan(admin, meta, { planId: plan, retire: false })).ok).toBe(false);
    ok(await M.savePricePlan(admin, meta, { id: again, name: `${name} new` }));
    ok(await M.retirePricePlan(admin, meta, { planId: plan, retire: false }));
  });

  it("refuse a retired plan in the database too, and record what changed", async () => {
    const p2 = ok(await M.savePricePlan(admin, meta, { name: `Spare ${randomBytes(3).toString("hex")}` })).id;
    ok(await M.retirePricePlan(admin, meta, { planId: p2, retire: true }));
    await expect(db("insert into messaging.tenant_price_plans(tenant_id, plan_id) values ($1, $2)", [u, p2])).rejects.toThrow(/retired/);
    await expect(db("insert into messaging.rate_cards(plan_id, country, network, class, price_ucr) values ($1, 'ZM', '*', '*', 1)", [p2])).rejects.toThrow(/retired/);
    const [r] = await db<{ metadata: { name: string } }>("select metadata from platform.audit_log where action = 'sms.price_plan_retired' and target_id = $1", [p2]);
    expect(r.metadata.name).toMatch(/^Spare /);
    ok(await M.setBusinessPricePlan(admin, meta, { tenantId: u, planId: null }));
    const [off] = await db<{ target_type: string; metadata: { was: string | null; now: string | null } }>(
      "select target_type, metadata from platform.audit_log where action = 'sms.price_plan_assigned' and tenant_id = $1", [u]);
    expect(off).toEqual({ target_type: "tenant", metadata: { was: null, now: null } });
  });

  it("are never visible to a business", async () => {
    await expect(M.listPricePlans(owner)).rejects.toThrow(ForbiddenError);
    await expect(M.pricePlanPrices(owner, { planId: plan })).rejects.toThrow(ForbiddenError);
    // Nor can a business put itself on a cheaper plan or add a price line, even straight to the database.
    const asBiz = (sql: string, args: unknown[]) => withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query(sql, args));
    await expect(asBiz("insert into messaging.tenant_price_plans(tenant_id, plan_id) values ($1, $2)", [t, plan])).rejects.toThrow();
    await expect(asBiz("insert into messaging.rate_cards(plan_id, country, network, class, price_ucr) values ($1, 'ZM', '*', '*', 1)", [plan])).rejects.toThrow();
    await expect(asBiz("update messaging.price_plans set name = 'x' where id = $1 returning id", [plan]).then((r) => r.rowCount)).resolves.toBe(0);
  });
});
