import { describe, it, expect, beforeAll } from "vitest";
import * as M from "@/modules/messaging";
import * as C from "@/modules/admin/commands";
import * as R from "@/modules/billing/resellers";
import { ForbiddenError } from "@/modules/identity/errors";
import type { Actor } from "@/modules/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { asOwner, makeTenant, makeUser, PLATFORM_ACTOR } from "../helpers/fixtures";
import { codeFor } from "../helpers/authenticator";

/*
 * Reseller price plans and branding (IND-024 G13, migration 0121). Isolation and permissions first: only a reseller's
 * owner prices, only its own customers, and nobody else reads its lines. Then the money: a customer pays its
 * reseller's price plus the markup, a line for one customer beats the line for all, the super admin's own price for a
 * business still wins, each reseller up the tree earns its own difference, and earnings are paid once in whole credits.
 * Prices use Tuvalu (TV), which no other test prices, so the platform list line here can't disturb them.
 */

const meta = { ip: "203.0.113.121", userAgent: "vitest reseller prices" };
const SMS = { prove: false, launch: true, run: false, sms: true };
const UCR = 1_000_000;
const ok = <T>(r: M.Result<T> | C.Result): T => { if (!r.ok) throw new Error(r.error); return ("data" in r ? r.data : undefined) as T; };
const person = async (tenant: string, role: Actor["role"]): Promise<Actor> => ({ userId: await makeUser(tenant, role), tenantId: tenant, role, products: SMS });
const asBiz = (a: Actor) => ({ tenantId: a.tenantId!, userId: a.userId, role: a.role as "owner" });
const priceOf = (a: Actor, network = "mtn") => withTenant(asBiz(a), async (q) => Number((await q.query("select messaging.my_price('TV', $1, 'marketing') p", [network])).rows[0].p));
const earned = async (t: string) => Number((await asOwner<{ e: string }>("select coalesce(sum(earned_ucr), 0) e from messaging.reseller_earnings where tenant_id = $1", [t]))[0].e);
const earnings = async (t: string) => Number((await asOwner<{ b: string }>("select coalesce(sum(delta), 0) b from billing.credit_ledger where tenant_id = $1 and kind = 'earning'", [t]))[0].b);

let admin: Actor;
/** A business made a reseller by the super admin, with its owner and a marketing lead. */
async function reseller(name: string, level: "reseller" | "super_reseller" = "reseller") {
  const t = await makeTenant(name);
  await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  ok(await C.saveReseller(admin, meta, { tenantId: t, name, level, maxCustomers: 50, maxOwedCredits: 0, active: true, code: await codeFor(admin.userId) }));
  return { t, owner: await person(t, "owner"), lead: await person(t, "marketing_lead") };
}
/** A business that buys from `of` (added the way the super admin adds one). */
async function customer(of: string, name: string) {
  const t = await makeTenant(name);
  await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  await asOwner("insert into billing.reseller_customers(tenant_id, reseller_tenant_id, joined_by, display_name) values ($1, $2, 'platform', $3)", [t, of, name]);
  return { t, owner: await person(t, "owner") };
}
/** One saved message from a campaign, as gw_accept saves it: the trigger notes earnings on every insert. */
async function sent(t: string, priceUcr: number, parts = 1) {
  const [c] = await asOwner<{ id: string }>(`insert into messaging.campaigns(tenant_id, name, sender, class, text_enc, parts, encoding)
    values ($1, 'Priced', 'TestCo', 'marketing', 'v1.x.y.z', 1, 'gsm7') returning id`, [t]);
  await asOwner(`insert into messaging.messages(tenant_id, ref, door, campaign_id, sender, msisdn, country, network, class, parts, encoding, price_ucr, expires_at)
    values ($1, substr(md5(random()::text), 1, 16), 'web', $4, 'TestCo', 6889001234, 'TV', 'mtn', 'marketing', $2, 'gsm7', $3, now() + interval '1 day')`, [t, parts, priceUcr, c.id]);
}

let res: Awaited<ReturnType<typeof reseller>>, cust: Awaited<ReturnType<typeof customer>>, other: Awaited<ReturnType<typeof customer>>;
let outsider: Actor;

beforeAll(async () => {
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  // The platform's list price for Tuvalu: 1 credit a part.
  await asOwner("insert into messaging.rate_cards(country, network, class, price_ucr) select 'TV', '*', '*', 1000000 where not exists (select 1 from messaging.rate_cards where country = 'TV' and tenant_id is null and plan_id is null)");
  res = await reseller("Pricing Reseller");
  cust = await customer(res.t, "Priced Customer");
  other = await customer(res.t, "Other Customer");
  const o = await makeTenant("Not A Customer");
  outsider = await person(o, "owner");
});

describe("reseller prices: isolation and permissions first", () => {
  it("only the reseller's owner reads or changes prices", async () => {
    await expect(M.resellerPricing(res.lead)).rejects.toThrow(ForbiddenError);
    await expect(M.saveResellerPrice(res.lead, meta, { customerTenantId: null, country: "TV", network: "*", markupPct: 10, markupCredits: 0 })).rejects.toThrow(ForbiddenError);
    // The database says the same whatever the app does.
    await expect(withTenant(asBiz(res.lead), (q) => q.query("insert into messaging.reseller_prices(tenant_id, country, network, markup_pct) values ($1, 'TV', '*', 10)", [res.t]))).rejects.toThrow();
  });
  it("a reseller prices only its own customers; a business that isn't a reseller prices nobody", async () => {
    expect(await M.saveResellerPrice(res.owner, meta, { customerTenantId: outsider.tenantId, country: "TV", network: "*", markupPct: 10, markupCredits: 0 })).toMatchObject({ ok: false, field: "customerTenantId" });
    expect(await M.saveResellerPrice(outsider, meta, { customerTenantId: null, country: "TV", network: "*", markupPct: 10, markupCredits: 0 })).toMatchObject({ ok: false });
    await expect(withTenant(asBiz(outsider), (q) => q.query("insert into messaging.reseller_prices(tenant_id, customer_tenant_id, country, network, markup_pct) values ($1, $2, 'TV', '*', 300)", [res.t, cust.t]))).rejects.toThrow();
  });
  it("only the markup of a line can change, and the person who changed it is always the signed-in one", async () => {
    ok(await M.saveResellerPrice(res.owner, meta, { customerTenantId: null, country: "TV", network: "*", markupPct: 20, markupCredits: 0 }));
    const [l] = await asOwner<{ updated_by: string }>("select updated_by from messaging.reseller_prices where tenant_id = $1", [res.t]);
    expect(l.updated_by).toBe(res.owner.userId);
    await expect(withTenant(asBiz(res.owner), (q) => q.query("update messaging.reseller_prices set country = 'NG' where tenant_id = $1", [res.t]))).rejects.toThrow();
  });
  it("customers and other businesses read none of the reseller's lines or earnings; the super admin reads them", async () => {
    for (const a of [cust.owner, outsider]) {
      const seen = await withTenant(asBiz(a), async (q) => [(await q.query("select 1 from messaging.reseller_prices")).rowCount, (await q.query("select 1 from messaging.reseller_earnings")).rowCount]);
      expect(seen).toEqual([0, 0]);
    }
    expect((await withPlatform(PLATFORM_ACTOR, (q) => q.query("select 1 from messaging.reseller_prices where tenant_id = $1", [res.t]))).rowCount).toBe(1);
  });
});

describe("what customers pay", () => {
  it("adds the reseller's markup to its own price; a line for one customer beats the line for all", async () => {
    expect(await priceOf(cust.owner)).toBe(1.2 * UCR);
    ok(await M.saveResellerPrice(res.owner, meta, { customerTenantId: cust.t, country: "TV", network: "*", markupPct: 0, markupCredits: 0.5 }));
    expect(await priceOf(cust.owner)).toBe(1.5 * UCR);
    expect(await priceOf(other.owner)).toBe(1.2 * UCR);
    // The reseller itself still pays the platform's price, and so does a business that isn't a customer.
    expect(await priceOf(res.owner)).toBe(UCR);
    expect(await priceOf(outsider)).toBe(UCR);
  });
  it("shows the reseller what it pays and what each customer pays", async () => {
    const p = await M.resellerPricing(res.owner);
    expect(p.lines.map((l) => [l.customer, l.yourPrice, l.customerPays])).toEqual([["All customers", 1, 1.2], ["Priced Customer", 1, 1.5]]);
  });
  it("tells the customer, in its own audit log, that its reseller changed its price", async () => {
    expect((await asOwner("select 1 from platform.audit_log where tenant_id = $1 and action = 'reseller.price_set'", [cust.t])).length).toBeGreaterThanOrEqual(1);
  });
  it("the super admin's own price for a business still wins over its reseller's", async () => {
    await asOwner("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values ($1, 'TV', '*', '*', 900000)", [other.t]);
    expect(await priceOf(other.owner)).toBe(900_000);
    // And it earns the reseller nothing, since the reseller didn't price it.
    const before = await earned(res.t);
    await sent(other.t, 900_000);
    expect(await earned(res.t)).toBe(before);
  });
  it("removing a line puts the customer back on the line for all customers", async () => {
    const id = (await M.resellerPricing(res.owner)).lines.find((l) => l.customerTenantId === cust.t)!.id;
    ok(await M.removeResellerPrice(res.owner, meta, { id }));
    expect(await priceOf(cust.owner)).toBe(1.2 * UCR);
    ok(await M.saveResellerPrice(res.owner, meta, { customerTenantId: cust.t, country: "TV", network: "*", markupPct: 0, markupCredits: 0.5 }));
  });
});

describe("earnings", () => {
  it("notes what the reseller earned on its customers' texts, and nothing on free ones", async () => {
    const before = await earned(res.t);
    await sent(cust.t, 3 * UCR, 2); // 2 parts at 1.5 credits; the reseller pays 1 a part
    await sent(cust.t, 0, 1);       // a free skip
    expect(await earned(res.t) - before).toBe(UCR);
  });
  it("pays whole credits from earlier days once, and carries the rest", async () => {
    await sent(cust.t, 1.5 * UCR); // +0.5 credit
    await asOwner("update messaging.reseller_earnings set day = current_date - 1 where tenant_id = $1", [res.t]);
    const was = await earnings(res.t);
    await M.payResellerEarnings();
    expect(await earnings(res.t) - was).toBe(1);
    await M.payResellerEarnings();
    expect(await earnings(res.t) - was).toBe(1);
    expect((await M.resellerPricing(res.owner)).earnings).toMatchObject({ paid: 1, waiting: 0.5 });
  });
  it("only scheduled work pays earnings", async () => {
    await expect(withPlatform({ userId: admin.userId }, (q) => q.query("select * from messaging.pay_reseller_earnings()"))).rejects.toThrow(/scheduled work only/);
    await expect(withTenant(asBiz(res.owner), (q) => q.query("select * from messaging.pay_reseller_earnings()"))).rejects.toThrow();
  });
  it("each level of a super reseller's tree earns its own difference", async () => {
    const top = await reseller("Top Reseller", "super_reseller");
    const mid = await customer(top.t, "Middle Reseller");
    ok(await C.saveReseller(admin, meta, { tenantId: mid.t, name: "Middle Reseller", level: "reseller", maxCustomers: 5, maxOwedCredits: 0, active: true, code: await codeFor(admin.userId) }));
    const end = await customer(mid.t, "End Customer");
    ok(await M.saveResellerPrice(top.owner, meta, { customerTenantId: null, country: "TV", network: "*", markupPct: 10, markupCredits: 0 }));
    ok(await M.saveResellerPrice(mid.owner, meta, { customerTenantId: null, country: "TV", network: "*", markupPct: 50, markupCredits: 0 }));
    expect(await priceOf(mid.owner)).toBe(1_100_000);
    expect(await priceOf(end.owner)).toBe(1_650_000);
    await sent(end.t, 1_650_000);
    expect([await earned(mid.t), await earned(top.t)]).toEqual([550_000, 100_000]);
  });
  it("never pays the levels together more than the customer was charged, even if a price changed in between", async () => {
    const top = await reseller("Race Top", "super_reseller");
    const mid = await customer(top.t, "Race Middle");
    ok(await C.saveReseller(admin, meta, { tenantId: mid.t, name: "Race Middle", level: "reseller", maxCustomers: 5, maxOwedCredits: 0, active: true, code: await codeFor(admin.userId) }));
    const end = await customer(mid.t, "Race Customer");
    ok(await M.saveResellerPrice(top.owner, meta, { customerTenantId: null, country: "TV", network: "*", markupPct: 200, markupCredits: 0 }));
    ok(await M.saveResellerPrice(mid.owner, meta, { customerTenantId: null, country: "TV", network: "*", markupPct: 10, markupCredits: 0 }));
    // Charged at an older, lower price (1.2 credits) than the chain gives now (top 3, middle 3.3).
    await sent(end.t, 1_200_000);
    expect(await earned(mid.t)).toBe(0);
    expect(await earned(top.t)).toBe(200_000);
  });
  it("refuses a reseller tree deeper than three levels or one that loops", async () => {
    const a = await reseller("Deep A", "super_reseller");
    const b = await customer(a.t, "Deep B");
    ok(await C.saveReseller(admin, meta, { tenantId: b.t, name: "Deep B", level: "super_reseller", maxCustomers: 5, maxOwedCredits: 0, active: true, code: await codeFor(admin.userId) }));
    const c = await customer(b.t, "Deep C");
    ok(await C.saveReseller(admin, meta, { tenantId: c.t, name: "Deep C", level: "reseller", maxCustomers: 5, maxOwedCredits: 0, active: true, code: await codeFor(admin.userId) }));
    await customer(c.t, "Deep D"); // three hops up from D to A: fine
    const add = (t: string, under: string) => asOwner("insert into billing.reseller_customers(tenant_id, reseller_tenant_id, joined_by, display_name) values ($1, $2, 'platform', 'Moved')", [t, under]);
    await expect(add(a.t, c.t)).rejects.toThrow(/loop/);
    const top = await reseller("Above A", "super_reseller");
    await expect(add(a.t, top.t)).rejects.toThrow(/three levels/);
  });
  it("a suspended reseller business stops pricing its customers", async () => {
    const r = await reseller("Suspended Reseller");
    const c = await customer(r.t, "Suspended Customer");
    ok(await M.saveResellerPrice(r.owner, meta, { customerTenantId: null, country: "TV", network: "*", markupPct: 100, markupCredits: 0 }));
    expect(await priceOf(c.owner)).toBe(2 * UCR);
    await asOwner("update identity.tenants set status = 'suspended' where id = $1", [r.t]);
    expect(await priceOf(c.owner)).toBe(UCR);
  });
  it("a reseller switched off stops pricing its customers", async () => {
    const r = await reseller("Paused Reseller");
    const c = await customer(r.t, "Paused Customer");
    ok(await M.saveResellerPrice(r.owner, meta, { customerTenantId: null, country: "TV", network: "*", markupPct: 100, markupCredits: 0 }));
    expect(await priceOf(c.owner)).toBe(2 * UCR);
    await asOwner("update billing.resellers set active = false where tenant_id = $1", [r.t]);
    expect(await priceOf(c.owner)).toBe(UCR);
  });
});

describe("limits", () => {
  it("refuses markups past the caps", async () => {
    expect(await M.saveResellerPrice(res.owner, meta, { customerTenantId: null, country: "TV", network: "*", markupPct: 301, markupCredits: 0 })).toMatchObject({ ok: false, field: "markupPct" });
    expect(await M.saveResellerPrice(res.owner, meta, { customerTenantId: null, country: "TV", network: "*", markupPct: 0, markupCredits: 6 })).toMatchObject({ ok: false, field: "markupCredits" });
    expect(await M.saveResellerPrice(res.owner, meta, { customerTenantId: null, country: "TV", network: "*", markupPct: 0, markupCredits: 0 })).toMatchObject({ ok: false });
    expect(await M.saveResellerPrice(res.owner, meta, { customerTenantId: null, country: "NG", network: "vodafone", markupPct: 5, markupCredits: 0 })).toMatchObject({ ok: false, field: "network" });
  });
  it("keeps at most 200 lines per reseller", async () => {
    const r = await reseller("Busy Reseller");
    await withTenant(asBiz(r.owner), (q) => q.query(`insert into messaging.reseller_prices(tenant_id, country, network, markup_pct)
      select $1, chr(65 + i / 26) || chr(65 + i % 26), '*', 1 from generate_series(0, 199) i`, [r.t]));
    expect(await M.saveResellerPrice(r.owner, meta, { customerTenantId: null, country: "ZZ", network: "*", markupPct: 1, markupCredits: 0 })).toMatchObject({ ok: false, error: expect.stringMatching(/200/) });
  });
});

describe("branding", () => {
  it("the reseller's owner sets how customers reach it, and its customers see it", async () => {
    await expect(M.setResellerContact(res.lead, { email: "help@reseller.test", phone: "" })).rejects.toThrow(ForbiddenError);
    expect(await M.setResellerContact(res.owner, { email: "not an email", phone: "" })).toMatchObject({ ok: false, field: "email" });
    ok(await M.setResellerContact(res.owner, { email: "help@reseller.test", phone: "+234 803 000 0000" }));
    const seen = await withTenant(asBiz(cust.owner), (q) => R.myReseller(q));
    expect([seen.buysFromEmail, seen.buysFromPhone]).toEqual(["help@reseller.test", "+234 803 000 0000"]);
    expect((await withTenant(asBiz(outsider), (q) => R.myReseller(q))).buysFromEmail).toBeNull();
    // A business that isn't a reseller can't set it.
    expect(await M.setResellerContact(outsider, { email: "x@y.test", phone: "" })).toMatchObject({ ok: false });
  });
  it("a customer's SMS area can wear its reseller's branded look; nobody else's", async () => {
    await asOwner("insert into business.branding(tenant_id, app_name) values ($1, 'Acme Texts') on conflict (tenant_id) do update set app_name = 'Acme Texts'", [res.t]);
    const brand = (a: Actor) => withTenant(asBiz(a), async (q) => (await q.query("select app_name from business.my_reseller_brand()")).rows.map((r) => r.app_name));
    expect(await brand(cust.owner)).toEqual(["Acme Texts"]);
    expect(await brand(outsider)).toEqual([]);
    expect(await brand(res.owner)).toEqual([]);
  });
});
