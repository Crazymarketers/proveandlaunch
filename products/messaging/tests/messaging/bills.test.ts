import { describe, it, expect, beforeAll } from "vitest";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { mockBills } from "@/platform/integrations/adapters/mock-bills";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, STAFF_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";
import { codeFor } from "../../../../tests/helpers/authenticator";

/*
 * BetaSMS spec phase 5c (migration 0103): airtime and bills. Who may buy and see (the owner only, a business the super
 * admin switched on, settled paid credits; isolation; staff only in a support session), that nobody buys without paying and the limits hold, the
 * job (delivered, refused and refunded, unclear and checked, never bought twice), and the console's decisions.
 */

const meta = { ip: "203.0.113.97", userAgent: "vitest bills" };
const SMS = { prove: false, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const balanceOf = async (tenant: string) => Number((await db<{ b: string }>("select coalesce(sum(delta),0)::text b from billing.credit_ledger where tenant_id = $1", [tenant]))[0].b);
const statusOf = async (id: string) => (await db<{ status: string; refunded_credits: number; token: string | null }>("select status, refunded_credits, token from messaging.bill_orders where id = $1", [id]))[0];

let t: string, other: string, owner: Actor, lead: Actor, member: Actor, otherOwner: Actor, admin: Actor;
let airtime: string, electricity: string, bundle: string;
const person = async (tenant: string, role: Actor["role"]): Promise<Actor> => ({ userId: await makeUser(tenant, role), tenantId: tenant, role, products: SMS });

beforeAll(async () => {
  t = await makeTenant("Bills Ltd"); other = await makeTenant("Other Bills Ltd");
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, other], JSON.stringify(SMS)]);
  owner = await person(t, "owner"); lead = await person(t, "marketing_lead"); member = await person(t, "marketing_member");
  otherOwner = await person(other, "owner");
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  // ₦5 a credit, so ₦500 of airtime with a 2% fee is ₦510 = 102 credits.
  await asOwner("insert into messaging.credit_value(currency, minor_per_credit) values ('NGN', 500) on conflict (id) do update set currency = 'NGN', minor_per_credit = 500");
  await asOwner("update messaging.bill_settings set daily_limit_minor = 5000000, code_above_minor = 100000000, settle_days = 7 where id = 1");
  // Paid for 10 days ago, so settled (S-314).
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id, created_at) values ($1, 20000, 'test top-up', 'purchase', null, now() - interval '10 days')", [t]);
  ok(await M.setBillBusiness(admin, meta, { tenantId: t, on: true, note: "ID checked" }));
  airtime = ok(await M.saveBillProduct(admin, meta, { kind: "airtime", biller: "mtn", name: "MTN airtime", minNaira: 50, maxNaira: 50000, feePct: 2, active: true })).id;
  electricity = ok(await M.saveBillProduct(admin, meta, { kind: "electricity", biller: "ikedc_prepaid", name: "Ikeja Electric prepaid", minNaira: 1000, maxNaira: 100000, feePct: 1, active: true })).id;
  bundle = ok(await M.saveBillProduct(admin, meta, { kind: "data", biller: "glo", name: "Glo 1GB", code: "GLO-1GB", fixedNaira: 300, feePct: 0, active: true })).id;
});

describe("who may", () => {
  it("lets only the super admin change products and limits", async () => {
    await expect(M.saveBillProduct(owner, meta, { kind: "airtime", biller: "mtn", name: "x", minNaira: 1, maxNaira: 2, feePct: 0, active: true })).rejects.toBeInstanceOf(ForbiddenError);
    expect((await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("update messaging.bill_products set fee_pct = 0"))).rowCount).toBe(0);
    expect((await M.setBillSettings(admin, meta, { dailyLimitNaira: 50000, codeAboveNaira: 10000, settleDays: 7, code: "000000" })).ok).toBe(false);
  });

  it("lets only the owner buy (an SMS allowance doesn't reach bills, S-315)", async () => {
    await expect(M.myBills(member)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.myBills(lead)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.orderBill(lead, meta, { productId: airtime, account: "08031234567", amountNaira: 500 })).rejects.toBeInstanceOf(ForbiddenError);
    // Not even straight to the database function.
    for (const [who, role] of [[member, "marketing_member"], [lead, "marketing_lead"]] as const)
      await expect(withTenant({ tenantId: t, userId: who.userId, role }, (q) => q.query("select * from messaging.buy_bill($1, '08031234567', 50000, null, true)", [airtime]))).rejects.toThrow(/only the owner/);
    const mine = await M.myBills(owner);
    expect(mine.products.map((p) => p.id)).toEqual(expect.arrayContaining([airtime, electricity, bundle]));
    expect(mine.limits).toMatchObject({ dailyLimitMinor: 5000000, enabled: true, usableCredits: 20000, koboPerCredit: 500 });
  });

  it("is off unless the super admin switched it on, and spends only paid, settled credits (S-314)", async () => {
    const fresh = await makeTenant("Fresh Bills Ltd");
    await asOwner("update identity.tenants set products = $2 where id = $1", [fresh, JSON.stringify(SMS)]);
    const freshOwner = await person(fresh, "owner");
    await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 5000, 'trial', 'promo', null), ($1, 5000, 'card today', 'purchase', null)", [fresh]);
    const r1 = await M.orderBill(freshOwner, meta, { productId: airtime, account: "08031234567", amountNaira: 100 });
    expect(r1.ok ? "" : r1.error).toMatch(/switched on/);
    await expect(M.setBillBusiness(owner, meta, { tenantId: fresh, on: true })).rejects.toBeInstanceOf(ForbiddenError);
    ok(await M.setBillBusiness(admin, meta, { tenantId: fresh, on: true }));
    const r2 = await M.orderBill(freshOwner, meta, { productId: airtime, account: "08031234567", amountNaira: 100 });
    expect(r2.ok ? "" : r2.error).toMatch(/paid for/);
    expect((await M.myBills(freshOwner)).limits.usableCredits).toBe(0);
  });

  it("never lets the app make, change or read the provider of an order", async () => {
    const as = (sql: string, args: unknown[] = []) => withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query(sql, args));
    await expect(as("insert into messaging.bill_orders(tenant_id, product_id, kind, biller, account, amount_minor, fee_minor, credits, created_by) values ($1, $2, 'airtime', 'mtn', '08031234567', 100, 0, 1, $3)", [t, airtime, owner.userId])).rejects.toThrow();
    await expect(as("update messaging.bill_orders set status = 'done'")).rejects.toThrow();
    await expect(as("select provider_ref from messaging.bill_orders")).rejects.toThrow();
  });
});

describe("buying", () => {
  let order: string;

  it("checks the number and the amount, then charges amount plus fee in credits", async () => {
    expect((await M.orderBill(owner, meta, { productId: airtime, account: "12345", amountNaira: 500 })).ok).toBe(false);
    expect((await M.orderBill(owner, meta, { productId: airtime, account: "08031234567", amountNaira: 10 })).ok).toBe(false);
    const before = await balanceOf(t);
    const r = ok(await M.orderBill(owner, meta, { productId: airtime, account: "+234 803 123 4567", amountNaira: 500 }));
    order = r.id;
    expect(r.credits).toBe(102);
    expect(await balanceOf(t)).toBe(before - 102);
    const [o] = await M.myBillOrders(owner);
    expect(o).toMatchObject({ id: order, account: "08031234567", amountMinor: 50000, feeMinor: 1000, credits: 102, status: "waiting" });
    // The ledger line says what, never the number.
    const line = (await db<{ reason: string; op: string }>("select reason, op from billing.credit_ledger where tenant_id = $1 order by created_at desc limit 1", [t]))[0];
    expect(line.op).toBe("sms_bills");
    expect(line.reason).not.toContain("0803");
  });

  it("keeps orders to the buyer, the managers and the business", async () => {
    await expect(M.myBillOrders(lead)).rejects.toBeInstanceOf(ForbiddenError);
    expect((await M.myBillOrders(otherOwner)).map((o) => o.id)).not.toContain(order);
    // Staff outside a support session see nothing.
    const seen = await withPlatform(STAFF_ACTOR, async (q) => (await q.query("select id from messaging.bill_orders where id = $1", [order])).rows);
    expect(seen).toHaveLength(0);
  });

  it("charges a fixed price whatever amount is sent, and re-checks a meter with the provider", async () => {
    expect(ok(await M.orderBill(owner, meta, { productId: bundle, account: "08051234567", amountNaira: 1 })).credits).toBe(60);
    expect((await M.orderBill(owner, meta, { productId: electricity, account: "4500009999", amountNaira: 2000 })).ok).toBe(false);
    const r = ok(await M.checkBillAccount(owner, meta, { productId: electricity, account: "45000 12345" }));
    expect(r.customerName).toBe("Demo Customer");
  });

  it("needs an authenticator code once the day's purchases pass the threshold, however they are split (S-318)", async () => {
    await asOwner("update messaging.bill_settings set code_above_minor = 1000000 where id = 1");
    const r = await M.orderBill(owner, meta, { productId: electricity, account: "4500012345", amountNaira: 20000 });
    expect(r).toMatchObject({ ok: false, field: "code" });
    const got = ok(await M.orderBill(owner, meta, { productId: electricity, account: "4500012345", amountNaira: 20000, code: await codeFor(owner.userId) }));
    expect(got.credits).toBe(Math.ceil((2000000 + 20000) / 500));
    // Today is now over the threshold, so even a small one needs a code, and the database says so too.
    expect(await M.orderBill(owner, meta, { productId: airtime, account: "08031234567", amountNaira: 100 })).toMatchObject({ ok: false, field: "code" });
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("select * from messaging.buy_bill($1, '08031234567', 10000, null, false)", [airtime]))).rejects.toThrow(/code needed/);
    await asOwner("update messaging.bill_settings set code_above_minor = 100000000 where id = 1");
  });

  it("holds the daily limit and the balance", async () => {
    await asOwner("update messaging.bill_settings set daily_limit_minor = 2100000 where id = 1");
    const r = await M.orderBill(owner, meta, { productId: airtime, account: "08031234567", amountNaira: 900 });
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toMatch(/limit/);
    await asOwner("update messaging.bill_settings set daily_limit_minor = 5000000 where id = 1");
    const poor = await makeTenant("Poor Bills Ltd");
    await asOwner("update identity.tenants set products = $2 where id = $1", [poor, JSON.stringify(SMS)]);
    const poorOwner = await person(poor, "owner");
    expect((await M.orderBill(poorOwner, meta, { productId: airtime, account: "08031234567", amountNaira: 500 })).ok).toBe(false);
  });

  it("stops at once when the super admin switches bills off", async () => {
    await asOwner("insert into messaging.business_features(tenant_id, off, updated_by) values ($1, array['bills'], $2) on conflict (tenant_id) do update set off = array['bills']", [t, admin.userId]);
    expect((await M.orderBill(owner, meta, { productId: airtime, account: "08031234567", amountNaira: 100 })).ok).toBe(false);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("select * from messaging.buy_bill($1, '08031234567', 10000, null, true)", [airtime]))).rejects.toThrow(/off/);
    await asOwner("update messaging.business_features set off = '{}' where tenant_id = $1", [t]);
  });
});

describe("the job", () => {
  it("delivers, records tokens, and refunds what the provider refused", async () => {
    const good = ok(await M.orderBill(owner, meta, { productId: electricity, account: "4500054321", amountNaira: 1500 })).id;
    const refused = ok(await M.orderBill(owner, meta, { productId: airtime, account: "08030000000", amountNaira: 200 }));
    const before = await balanceOf(t);
    await M.runBills();
    const g = await statusOf(good);
    expect(g.status).toBe("done");
    expect(g.token).toMatch(/^[0-9]{20}$/);
    expect(await statusOf(refused.id)).toMatchObject({ status: "failed", refunded_credits: refused.credits });
    expect(await balanceOf(t)).toBe(before + refused.credits);
    // A finished order never changes again, and a refund happens once.
    await withPlatform({ userId: "00000000-0000-0000-0000-000000000000" }, (q) => q.query("select messaging.set_bill_order($1, 'sending', 'failed', null, null, null, null)", [good]));
    await withPlatform({ userId: "00000000-0000-0000-0000-000000000000" }, (q) => q.query("select messaging.set_bill_order($1, 'checking', 'failed', null, null, null, null)", [good]));
    expect((await statusOf(good)).status).toBe("done");
    expect(await balanceOf(t)).toBe(before + refused.credits);
  });

  it("asks about an unclear purchase instead of buying again", async () => {
    const unclear = ok(await M.orderBill(owner, meta, { productId: airtime, account: "08032222222", amountNaira: 100 })).id;
    const pending = ok(await M.orderBill(owner, meta, { productId: airtime, account: "08031111111", amountNaira: 100 })).id;
    await M.runBills();
    expect((await statusOf(unclear)).status).toBe("done"); // checked in the same run: the provider had it
    expect((await statusOf(pending)).status).toBe("done");
    expect([...mockBills.keys()].filter((k) => k === unclear)).toHaveLength(1);
  });

  it("re-buys an order its provider never saw only after 15 minutes, from the same provider (S-316)", async () => {
    const id = ok(await M.orderBill(owner, meta, { productId: airtime, account: "08037777777", amountNaira: 100 })).id;
    await asOwner("update messaging.bill_orders set status = 'checking', via = 'mock', attempts = 1, sent_at = now() where id = $1", [id]);
    await M.runBills();
    expect((await statusOf(id)).status).toBe("checking");
    await asOwner("update messaging.bill_orders set sent_at = now() - interval '20 minutes' where id = $1", [id]);
    await M.runBills();
    expect((await statusOf(id)).status).toBe("waiting");
    await M.runBills();
    expect((await statusOf(id)).status).toBe("done");
    expect(mockBills.get(id)).toBeTruthy();
  });

  it("only lets the scheduled job run its steps", async () => {
    await expect(withPlatform({ userId: admin.userId }, (q) => q.query("select * from messaging.claim_bill_orders(5)"))).rejects.toThrow();
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("select * from messaging.claim_bill_orders(5)"))).rejects.toThrow();
  });
});

describe("console", () => {
  it("decides an order in review with a code, refunding once", async () => {
    const id = ok(await M.orderBill(owner, meta, { productId: airtime, account: "08036666666", amountNaira: 100 })).id;
    await asOwner("update messaging.bill_orders set status = 'review', sent_at = now() - interval '2 days' where id = $1", [id]);
    const list = await M.billOrdersForReview(admin);
    const row = list.find((o) => o.id === id)!;
    expect(row.accountEnd).toBe("6666");
    expect(JSON.stringify(row)).not.toContain("08036666666");
    expect((await M.resolveBillOrder(admin, meta, { id, outcome: "failed", note: "Provider has no record", code: "000000" })).ok).toBe(false);
    const before = await balanceOf(t);
    ok(await M.resolveBillOrder(admin, meta, { id, outcome: "failed", note: "Provider has no record", code: await codeFor(admin.userId) }));
    expect(await balanceOf(t)).toBe(before + 21);
    expect((await M.resolveBillOrder(admin, meta, { id, outcome: "done", note: "Again", code: await codeFor(admin.userId) })).ok).toBe(false);
    await expect(M.resolveBillOrder(owner, meta, { id, outcome: "done", note: "Mine", code: "123456" })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("changes limits with a code and shows traffic as counts", async () => {
    ok(await M.setBillSettings(admin, meta, { dailyLimitNaira: 60000, codeAboveNaira: 15000, settleDays: 7, code: await codeFor(admin.userId) }));
    expect(await M.billSettings(admin)).toEqual({ dailyLimitMinor: 6000000, codeAboveMinor: 1500000, settleDays: 7 });
    const mine = (await M.billTraffic(admin)).find((r) => r.tenantId === t)!;
    expect(mine.orders).toBeGreaterThan(3);
    expect(mine.failed).toBeGreaterThan(0);
  });
});
