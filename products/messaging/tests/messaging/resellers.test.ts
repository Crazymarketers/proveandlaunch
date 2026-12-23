import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as M from "@/products/messaging/messaging";
import * as C from "@/platform/admin/commands";
import * as R from "@/platform/billing/resellers";
import { setTopupGateways, type TopupGateway } from "@/platform/billing/gateways";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withTenant } from "@/shared/db/tenant";
import { asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";
import { codeFor } from "../../../../tests/helpers/authenticator";

/*
 * BetaSMS spec, phase 3: resellers. Isolation and permissions first: a reseller sees and touches only its own
 * customers, a customer sees only its own row, only the owner moves credits, and only the super admin makes resellers.
 * Then money: units move from the reseller's wallet to a customer's and back without being made or lost, never more
 * than the reseller has, never more than it gave, credit within limits; customers buy from their reseller; the monthly
 * fee by traffic is charged once.
 */

const meta = { ip: "203.0.113.97", userAgent: "vitest resellers" };
const SMS = { prove: false, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T> | C.Result): T => { if (!r.ok) throw new Error(r.error); return ("data" in r ? r.data : undefined) as T; };
const bal = async (t: string) => Number((await asOwner<{ b: number }>("select coalesce(sum(delta),0)::int b from billing.credit_ledger where tenant_id = $1", [t]))[0].b);
const person = async (tenant: string, role: Actor["role"]): Promise<Actor> => ({ userId: await makeUser(tenant, role), tenantId: tenant, role, products: SMS });
const sms = (ids: string[]) => asOwner("update identity.tenants set products = $2 where id = any($1)", [ids, JSON.stringify(SMS)]);
const give = async (t: string, credits: number) => asOwner("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, $2, 'test purchase', 'purchase')", [t, credits]);
const asBiz = (a: Actor) => ({ tenantId: a.tenantId!, userId: a.userId, role: a.role as "owner" });

let res: string, cust: string, other: string, outsider: string;
let resOwner: Actor, resLead: Actor, custOwner: Actor, otherOwner: Actor, outsiderOwner: Actor, admin: Actor;
let code: string;

/** A fresh business that signs up through the reseller's link, as sign-up does it. */
async function joins(name = "Joiner " + Math.random().toString(36).slice(2, 7)) {
  const t = await makeTenant(name);
  await sms([t]);
  const o = await person(t, "owner");
  const done = await withTenant(asBiz(o), (q) => R.joinReseller(q, t, code.toLowerCase(), name));
  return { t, o, done };
}

beforeAll(async () => {
  res = await makeTenant("Acme SMS Reseller"); outsider = await makeTenant("Elsewhere Ltd");
  await sms([res, outsider]);
  resOwner = await person(res, "owner"); resLead = await person(res, "marketing_lead"); outsiderOwner = await person(outsider, "owner");
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  code = ok<{ code: string }>(await C.saveReseller(admin, meta, { tenantId: res, name: "Acme SMS", level: "reseller", maxCustomers: 3, maxOwedCredits: 500, active: true, code: await codeFor(admin.userId) })).code;
  ({ t: cust, o: custOwner } = await joins("Customer One"));
  ({ t: other, o: otherOwner } = await joins("Customer Two"));
  await give(res, 10_000);
});
afterAll(() => setTopupGateways(undefined));

describe("resellers: isolation and permissions first", () => {
  it("only the reseller's owner opens Customers or moves credits", async () => {
    await expect(M.resellerPage(resLead)).rejects.toThrow(ForbiddenError);
    await expect(M.moveCredits(resLead, meta, { customerTenantId: cust, direction: "give", credits: 5, reason: "x", code: "123456" })).rejects.toThrow(ForbiddenError);
    // And the database says the same, whatever the app does: only the owner role moves credits.
    await expect(withTenant(asBiz(resLead), (q) => q.query("select billing.reseller_transfer($1, 5, false, 'x')", [cust]))).rejects.toThrow(/only the owner/);
  });
  it("a reseller sees only its own customers; a customer sees only its own row and none of its reseller's money", async () => {
    const page = await M.resellerPage(resOwner);
    expect(page.customers.map((c) => c.tenantId).sort()).toEqual([cust, other].sort());
    const seen = await withTenant(asBiz(custOwner), async (q) => ({
      customers: (await q.query("select tenant_id from billing.reseller_customers")).rows.map((r) => r.tenant_id),
      resellers: (await q.query("select tenant_id from billing.resellers")).rowCount,
      list: (await q.query("select * from billing.my_reseller_customers()")).rowCount,
    }));
    expect(seen).toEqual({ customers: [cust], resellers: 0, list: 0 });
    expect((await withTenant(asBiz(outsiderOwner), (q) => q.query("select * from billing.reseller_customers"))).rowCount).toBe(0);
  });
  it("a business that isn't the reseller can't move credits to its customers", async () => {
    await give(outsider, 100);
    await expect(withTenant(asBiz(outsiderOwner), (q) => q.query("select billing.reseller_transfer($1, 5, false, 'steal')", [cust]))).rejects.toThrow(/not a reseller/);
    const out = await withTenant(asBiz(outsiderOwner), (q) => R.transfer(q, { customerTenantId: cust, credits: 5, onCredit: false, reason: "x" }));
    expect(out.ok).toBe(false);
    // A customer can't add itself to a reseller's list or change what it owes.
    await expect(withTenant(asBiz(custOwner), (q) => q.query("update billing.reseller_customers set owed_credits = 0, owed_limit = 999999 where tenant_id = $1", [cust])))
      .rejects.toThrow();
  });
  it("only the super admin makes resellers", async () => {
    await expect(C.saveReseller(outsiderOwner, meta, { tenantId: outsider, name: "Me", level: "super_reseller", maxCustomers: 9, maxOwedCredits: 0, active: true })).rejects.toThrow(ForbiddenError);
    await expect(withTenant(asBiz(outsiderOwner), (q) => q.query("insert into billing.resellers(tenant_id, display_name, code, created_by) values ($1, 'Me', 'ABCDEFGH', $2)", [outsider, outsiderOwner.userId])))
      .rejects.toThrow();
  });
});

describe("joining through the link", () => {
  it("ignores the reseller's own code, a business that already bought credits, and a full reseller", async () => {
    expect(await withTenant(asBiz(resOwner), (q) => R.joinReseller(q, res, code, "Self"))).toBe(false);
    const bought = await makeTenant(); const bo = await person(bought, "owner");
    await give(bought, 10);
    expect(await withTenant(asBiz(bo), (q) => R.joinReseller(q, bought, code, "Bought"))).toBe(false);
    expect((await joins()).done).toBe(true); // the third of 3
    expect((await joins()).done).toBe(false);
    expect(await withTenant(asBiz(bo), (q) => R.resellerCodeOk(q, code))).toBe(false); // full now
  });
  it("audits the join in the reseller's own log", async () => {
    expect((await asOwner("select 1 from platform.audit_log where tenant_id = $1 and action = 'reseller.customer_joined'", [res])).length).toBeGreaterThanOrEqual(2);
  });
});

describe("moving units", () => {
  it("needs the owner's authenticator code", async () => {
    expect(await M.moveCredits(resOwner, meta, { customerTenantId: cust, direction: "give", credits: 100, reason: "Paid" })).toMatchObject({ ok: false, field: "code" });
    expect(await M.moveCredits(resOwner, meta, { customerTenantId: cust, direction: "give", credits: 100, reason: "Paid", code: "000000" })).toMatchObject({ ok: false });
  });
  it("moves credits from the reseller to the customer without making or losing any", async () => {
    const [a, b] = [await bal(res), await bal(cust)];
    ok(await M.moveCredits(resOwner, meta, { customerTenantId: cust, direction: "give", credits: 1000, reason: "Paid by transfer", code: await codeFor(resOwner.userId) }));
    expect([await bal(res), await bal(cust)]).toEqual([a - 1000, b + 1000]);
    expect((await asOwner("select 1 from platform.audit_log where tenant_id = $1 and action = 'reseller.credits_received'", [cust])).length).toBe(1);
  });
  it("never moves more than the reseller has", async () => {
    const r = await M.moveCredits(resOwner, meta, { customerTenantId: cust, direction: "give", credits: 1_000_000, reason: "Too much", code: await codeFor(resOwner.userId) });
    expect(r).toMatchObject({ ok: false, field: "credits" });
  });
  it("gives on credit only within the customer's limit and the platform's ceiling, then records payments", async () => {
    // No limit yet: nothing on credit.
    expect(await M.moveCredits(resOwner, meta, { customerTenantId: other, direction: "give", credits: 10, onCredit: true, reason: "Later", code: await codeFor(resOwner.userId) }))
      .toMatchObject({ ok: false });
    expect(await M.setCustomerLimit(resOwner, meta, { customerTenantId: other, limit: 501 })).toMatchObject({ ok: false }); // over the 500 ceiling
    ok(await M.setCustomerLimit(resOwner, meta, { customerTenantId: other, limit: 300 }));
    ok(await M.moveCredits(resOwner, meta, { customerTenantId: other, direction: "give", credits: 300, onCredit: true, reason: "Invoice 7", code: await codeFor(resOwner.userId) }));
    expect(await M.moveCredits(resOwner, meta, { customerTenantId: other, direction: "give", credits: 1, onCredit: true, reason: "More", code: await codeFor(resOwner.userId) }))
      .toMatchObject({ ok: false });
    expect(await M.settleOwed(resOwner, meta, { customerTenantId: other, credits: 400, reason: "Too much" })).toMatchObject({ ok: false });
    expect(await M.settleOwed(resOwner, meta, { customerTenantId: other, credits: 100, reason: "Transfer 3" })).toMatchObject({ ok: true, data: { owed: 200 } });
    const w = await M.smsWallet(otherOwner);
    expect(w.reseller).toMatchObject({ name: "Acme SMS", owed: 200 });
  });
  it("takes back only credits it gave and the customer still has, never ones the customer bought", async () => {
    await give(cust, 5000); // the customer's own purchase
    const r = await M.moveCredits(resOwner, meta, { customerTenantId: cust, direction: "take_back", credits: 1001, reason: "Mistake", code: await codeFor(resOwner.userId) });
    expect(r).toMatchObject({ ok: false, field: "credits" });
    const [a, b] = [await bal(res), await bal(cust)];
    ok(await M.moveCredits(resOwner, meta, { customerTenantId: cust, direction: "take_back", credits: 1000, reason: "Mistake", code: await codeFor(resOwner.userId) }));
    expect([await bal(res), await bal(cust)]).toEqual([a + 1000, b - 1000]);
    expect(await M.moveCredits(resOwner, meta, { customerTenantId: cust, direction: "take_back", credits: 1, reason: "Again", code: await codeFor(resOwner.userId) })).toMatchObject({ ok: false });
  });
});

describe("credits a customer paid for stay its own (S-260)", () => {
  it("after the customer used what it was given, its own purchase can't be taken back", async () => {
    ok(await C.saveReseller(admin, meta, { tenantId: res, name: "Acme SMS", level: "reseller", maxCustomers: 4, maxOwedCredits: 500, active: true }));
    const { t, o } = await joins("Spender Ltd");
    ok(await M.moveCredits(resOwner, meta, { customerTenantId: t, direction: "give", credits: 500, reason: "Sale", code: await codeFor(resOwner.userId) }));
    await asOwner("insert into billing.credit_ledger(tenant_id, delta, reason, kind, op) values ($1, -500, 'SMS', 'usage', 'sms_gateway')", [t]);
    await give(t, 500); // bought on its own
    expect(await M.moveCredits(resOwner, meta, { customerTenantId: t, direction: "take_back", credits: 1, reason: "Grab", code: await codeFor(resOwner.userId) }))
      .toMatchObject({ ok: false, field: "credits" });
    expect(await bal(t)).toBe(500);
    // A customer sees none of its reseller's notes about moves.
    expect(await withTenant(asBiz(o), (q) => R.recentTransfers(q))).toEqual([]);
  });
});

describe("customers buy from their reseller", () => {
  const fake: TopupGateway = { key: "paystack", async start(p) { return `https://checkout.example.test/${p.reference}`; },
    async verify(reference) { return { status: "pending", amountMinor: 0, currency: "NGN", reference, providerRef: null }; }, webhookReference: () => null };
  beforeAll(async () => {
    setTopupGateways({ paystack: fake, flutterwave: null });
    await asOwner("insert into messaging.credit_value(currency, minor_per_credit) values ('NGN', 500) on conflict (id) do update set currency = 'NGN', minor_per_credit = 500");
  });
  it("can't use the platform's top-up page unless the reseller allows it (and the table agrees)", async () => {
    expect(await M.startSmsTopup(custOwner, meta, { gateway: "paystack", amount: 10000 })).toMatchObject({ ok: false });
    await expect(withTenant(asBiz(custOwner), (q) => q.query(`insert into billing.topups(tenant_id, gateway, reference, currency, amount_minor, credits, created_by)
      values ($1, 'paystack', 'pl_000000000000000000000abc', 'NGN', 100000, 200, $2)`, [cust, custOwner.userId]))).rejects.toThrow(/row-level security/);
    ok(await M.setCustomersTopUp(resOwner, meta, { on: true }));
    expect(await M.startSmsTopup(custOwner, meta, { gateway: "paystack", amount: 10000 })).toMatchObject({ ok: true });
    ok(await M.setCustomersTopUp(resOwner, meta, { on: false }));
  });
});

describe("super admin", () => {
  it("raising what customers may owe needs a code; lowering doesn't", async () => {
    expect(await C.saveReseller(admin, meta, { tenantId: res, name: "Acme SMS", level: "reseller", maxCustomers: 5, maxOwedCredits: 900, active: true })).toMatchObject({ ok: false });
    ok(await C.saveReseller(admin, meta, { tenantId: res, name: "Acme SMS", level: "reseller", maxCustomers: 5, maxOwedCredits: 400, active: true }));
  });
  it("refuses a loop, a reseller under a plain reseller, and a business that already has a reseller", async () => {
    expect(await C.addResellerCustomer(admin, meta, { resellerTenantId: res, customerTenantId: res, reason: "x" })).toMatchObject({ ok: false });
    expect(await C.addResellerCustomer(admin, meta, { resellerTenantId: res, customerTenantId: cust, reason: "x" })).toMatchObject({ ok: false });
    // The customer becomes a (plain) reseller: the original reseller can't then be put under it (loop), and the
    // customer can't stay under a plain reseller as a reseller itself.
    expect(await C.saveReseller(admin, meta, { tenantId: cust, name: "Cust", level: "reseller", maxCustomers: 5, maxOwedCredits: 0, active: true }))
      .toMatchObject({ ok: false });
    ok(await C.saveReseller(admin, meta, { tenantId: outsider, name: "Elsewhere", level: "reseller", maxCustomers: 5, maxOwedCredits: 0, active: true }));
    expect(await C.addResellerCustomer(admin, meta, { resellerTenantId: res, customerTenantId: outsider, reason: "x" })).toMatchObject({ ok: false });
  });
  it("takes a customer out, audited in both businesses' logs", async () => {
    ok(await C.removeResellerCustomer(admin, meta, { customerTenantId: other, reason: "Asked to leave" }));
    expect((await asOwner("select tenant_id from platform.audit_log where action = 'reseller.customer_removed' and tenant_id = any($1)", [[res, other]])).length).toBe(2);
    expect((await M.smsWallet(otherOwner)).reseller).toBeNull();
  });
  it("charges last month's fee by traffic once", async () => {
    ok(await C.saveResellerFees(admin, meta, { tiers: [{ upToCredits: 100, feeCredits: 10 }, { upToCredits: 1000, feeCredits: 50 }] }));
    expect(R.feeFor([{ upToCredits: 100, feeCredits: 10 }, { upToCredits: 1000, feeCredits: 50 }], 5000)).toBe(50);
    const month = new Date(Date.UTC(2026, 10, 15));
    await asOwner("insert into billing.credit_ledger(tenant_id, delta, reason, kind, op, created_at) values ($1, -150, 'SMS', 'usage', 'sms_gateway', $2)", [cust, month]);
    const before = await bal(res);
    const now = new Date(Date.UTC(2026, 11, 2));
    expect(await R.chargeResellerFees(now)).toBeGreaterThanOrEqual(1);
    await R.chargeResellerFees(now);
    expect(await bal(res)).toBe(before - 50);
    expect((await asOwner<{ used_credits: string }>("select used_credits from billing.reseller_fees where tenant_id = $1 and month = '2026-11-01'", [res]))[0].used_credits).toBe("150");
  });
});
