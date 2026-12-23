import { describe, it, expect, beforeAll } from "vitest";
import { Client } from "pg";
import { randomBytes } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { SYSTEM_USER_ID, withTenant } from "@/shared/db/tenant";

/*
 * The daily SMS money check (step 8, sms/design/money.md): for every business, the prices of all its accepted
 * messages must equal the whole credits charged for texts plus the fraction carried. A difference raises one alert
 * for the super admin and is never fixed automatically.
 */

const SMS = { prove: true, launch: true, run: false, sms: true };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
// The scheduled jobs' context: platform, but not a person.
const system = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform({ userId: SYSTEM_USER_ID }, async (q) => (await q.query(sql, args)).rows as T[]);
const meta = { ip: "203.0.113.7", userAgent: "vitest money" };
async function asGateway<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}

let t: string, key: string;
beforeAll(async () => {
  t = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  await db("with b as (insert into messaging.transactional_businesses(tenant_id) values ($1) on conflict do nothing) insert into messaging.sender_ids(tenant_id, sender, country, status, transactional, documents) values ($1, 'ShopNG', 'NG', 'approved', true, '{company_registration,sender_authorisation}')", [t]);
  await db("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values ($1, 'NG', '*', '*', 2500000)", [t]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 10, 'test top-up', 'purchase', null)", [t]);
  key = (await asOwner<{ id: string }>("insert into messaging.api_keys(tenant_id, label, prefix, secret_hash, mode) values ($1, 'k', $2, $3, 'live') returning id",
    [t, randomBytes(5).toString("hex"), randomBytes(32).toString("hex")]))[0].id;
});

const send = (msisdn: string) => asGateway("select messaging.gw_accept('http', $1, $2::jsonb)", [key, JSON.stringify([{ ref: randomBytes(8).toString("hex"),
  msisdn, country: "NG", network: "mtn", class: "transactional", sender: "ShopNG", parts: 1, encoding: "gsm7",
  expires_at: new Date(Date.now() + 3_600_000).toISOString(), text_enc: "v1.aa.bb.cc" }])]);

describe("SMS money check", () => {
  it("finds nothing wrong when prices, whole credits charged and the carried fraction agree", async () => {
    await send("2348031234567");
    await send("2348031234568");
    await send("2348031234569");
    // 3 x 2.5 credits: 7 whole credits charged and half a credit carried.
    const rows = await system<{ tenant_id: string }>("select * from messaging.sms_money_check()");
    expect(rows.find((r) => r.tenant_id === t)).toBeUndefined();
  });

  it("is for the scheduled check only: not a person on the console, a business or the gateway (S-079, S-080)", async () => {
    await expect(asOwner("set role proveandlaunch_app; select * from messaging.sms_money_check()")).rejects.toThrow();
    const owner = await makeUser(t, "owner");
    const person = await makeUser(null, "super_admin");
    await expect(withPlatform({ userId: person }, (q) => q.query("select * from messaging.sms_money_check()"))).rejects.toThrow(/scheduled check/);
    await expect(withTenant({ tenantId: t, userId: owner, role: "owner" }, (q) => q.query("select * from messaging.sms_money_check()"))).rejects.toThrow();
    await expect(withTenant({ tenantId: t, userId: owner, role: "owner" }, (q) => q.query("insert into messaging.money_checks(day) values ('2000-01-01')"))).rejects.toThrow();
    expect((await withTenant({ tenantId: t, userId: owner, role: "owner" }, (q) => q.query("select * from messaging.money_settlements"))).rows).toEqual([]);
    await expect(asGateway("select * from messaging.sms_money_check()")).rejects.toThrow(/permission/);
    await expect(asGateway("select billing.sms_charged_credits($1)", [t])).rejects.toThrow(/permission/);
  });

  it("doesn't count the business's Sales texts as gateway charges (S-077)", async () => {
    await asOwner("insert into billing.credit_ledger(tenant_id, delta, reason, kind, op, units) values ($1, -1, 'Text, 1 part', 'usage', 'sms', 1)", [t]);
    expect((await system<{ tenant_id: string }>("select tenant_id from messaging.sms_money_check()")).find((r) => r.tenant_id === t)).toBeUndefined();
  });

  it("reports a business whose charges don't match its messages, once a day, as an alert without personal data", async () => {
    // A gateway charge with no message behind it (the kind of drift the check exists for).
    await asOwner("insert into billing.credit_ledger(tenant_id, delta, reason, kind, op, units) values ($1, -1, 'SMS message, 1 part', 'usage', 'sms_gateway', 1)", [t]);
    const [row] = (await system<{ tenant_id: string; difference_ucr: string }>("select tenant_id, difference_ucr::text from messaging.sms_money_check()")).filter((r) => r.tenant_id === t);
    expect(row.difference_ucr).toBe("-1000000");
    await asOwner("delete from messaging.money_checks");
    const first = await M.checkSmsMoney();
    expect(first.ran).toBe(true);
    expect(first.mismatched).toBeGreaterThanOrEqual(1);
    const second = await M.checkSmsMoney();
    expect(second.ran).toBe(false);
    const alerts = await db<{ kind: string; severity: string; summary: string }>(
      "select kind, severity, summary from admin.security_alerts where tenant_id = $1 and kind = 'sms'", [t]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ severity: "high" });
    expect(alerts[0].summary).toMatch(/1 credit/);
    expect(alerts[0].summary).not.toMatch(/234|ShopNG/);
  });

  it("stops alerting once the super admin settles the difference, and records who did it (S-078)", async () => {
    const admin: Actor = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
    const owner: Actor = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
    await expect(M.settleSmsMoney(owner, meta, { tenantId: t, ucr: -1_000_000, reason: "x" })).rejects.toThrow(ForbiddenError);
    const r = await M.settleSmsMoney(admin, meta, { tenantId: t, ucr: -1_000_000, reason: "Charge made by hand while testing; refunded" });
    expect(r.ok).toBe(true);
    expect((await system<{ tenant_id: string }>("select tenant_id from messaging.sms_money_check()")).find((x) => x.tenant_id === t)).toBeUndefined();
    const [log] = await db<{ action: string; actor_user_id: string }>("select action, actor_user_id from platform.audit_log where target_id = $1 and action = 'sms.money_settled'", [t]);
    expect(log).toEqual({ action: "sms.money_settled", actor_user_id: admin.userId });
    await expect(asOwner("set role proveandlaunch_app; update messaging.money_settlements set ucr = 1")).rejects.toThrow();
  });

  it("runs once even when two ticks start together", async () => {
    await asOwner("delete from messaging.money_checks");
    const [a, b] = await Promise.all([M.checkSmsMoney(), M.checkSmsMoney()]);
    expect([a.ran, b.ran].filter(Boolean)).toHaveLength(1);
  });
});
