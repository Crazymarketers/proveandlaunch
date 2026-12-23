import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "pg";
import { randomBytes, randomUUID } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * Failure bursts and the daily failure summary (step 10c, sms/design/lessons-from-current-platform.md): a route
 * (country, network, class, partner) failing over the super admin's bar raises one alert an hour, and yesterday's
 * failing routes go out in one alert a day. Partner names appear only to the super admin.
 */

const meta = { ip: "203.0.113.12", userAgent: "vitest route failures" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
async function asGateway<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}
const alerts = (ref: string) => db<{ severity: string; summary: string }>(
  "select severity, summary from admin.security_alerts where kind = 'sms' and detail->>'ref' like $1", [ref + "%"]);

let t: string, key: string, partner: string, quiet: string, owner: Actor, admin: Actor;

/** Sends [n] messages on [network] through [via], answered with [status] and [code]. Returns their ids. */
async function batch(n: number, network: string, via: string, status: string, code: string | null): Promise<number[]> {
  const items = Array.from({ length: n }, (_, i) => ({ ref: randomBytes(8).toString("hex"), msisdn: `23480312${String(i).padStart(5, "0")}`,
    country: "NG", network, class: "marketing", sender: "ShopNG", parts: 1, encoding: "gsm7",
    expires_at: new Date(Date.now() + 3_600_000).toISOString(), text_enc: "v1.aa.bb.cc" }));
  const [{ r }] = await asGateway<{ r: { ids: string[] } }>("select messaging.gw_accept('http', $1, $2::jsonb) r", [key, JSON.stringify(items)]);
  const ids = r.ids.map(Number);
  await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify(ids.map((id) => ({ id, status: "submitted", partner_id: via, partner_ref: `f${id}` })))]);
  await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify(ids.map((id) => ({ id, status, error_code: code })))]);
  return ids;
}
const settings = (s: Partial<{ enabled: boolean; windowMinutes: number; minAnswered: number; failedPct: number }>) =>
  M.setFailureAlertSettings(admin, meta, { enabled: true, windowMinutes: 30, minAnswered: 10, failedPct: 30, ...s });

beforeAll(async () => {
  t = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  [partner, quiet] = [randomUUID(), randomUUID()];
  for (const id of [partner, quiet])
    await db("insert into messaging.partners(id, name, kind, host, port, currency, status) values ($1, $2, 'smpp', 'smsc.example.test', 2775, 'NGN', 'active')", [id, `Fail ${id.slice(0, 8)}`]);
  await db("with b as (insert into messaging.transactional_businesses(tenant_id) values ($1) on conflict do nothing) insert into messaging.sender_ids(tenant_id, sender, country, status, transactional, documents) values ($1, 'ShopNG', 'NG', 'approved', true, '{company_registration,sender_authorisation}')", [t]);
  await db("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values ($1, 'NG', '*', '*', 1000000)", [t]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 200, 'test top-up', 'purchase', null)", [t]);
  key = (await asOwner<{ id: string }>("insert into messaging.api_keys(tenant_id, label, prefix, secret_hash, mode) values ($1, 'k', $2, $3, 'live') returning id",
    [t, randomBytes(5).toString("hex"), randomBytes(32).toString("hex")]))[0].id;
});
afterAll(async () => { await settings({ minAnswered: 50, failedPct: 30 }); });

describe("route failure alerts", () => {
  it("are set by the super admin only, checked, and audited", async () => {
    await expect(M.setFailureAlertSettings(owner, meta, { enabled: true, windowMinutes: 30, minAnswered: 10, failedPct: 30 })).rejects.toThrow(ForbiddenError);
    expect((await settings({ windowMinutes: 1 })).ok).toBe(false);
    expect((await settings({ failedPct: 0 })).ok).toBe(false);
    ok(await settings({}));
    expect(await M.failureAlertSettings(admin)).toEqual({ enabled: true, windowMinutes: 30, minAnswered: 10, failedPct: 30 });
    expect((await db("select 1 from platform.audit_log where action = 'sms.failure_alerts_changed'")).length).toBeGreaterThan(0);
  });

  it("raise one alert an hour for a route failing over the bar, naming the most common failure", async () => {
    ok(await settings({}));
    await batch(8, "airtel", partner, "delivered", null);
    await batch(9, "airtel", partner, "failed", "dlr:34");
    await batch(3, "airtel", partner, "failed", "8");
    // Too few answered on another route: never an alert, however bad.
    await batch(5, "glo", quiet, "failed", "8");
    const first = await M.checkSmsFailures();
    expect(first.bursts).toBeGreaterThanOrEqual(1);
    const [a] = await alerts(`route-failures:NG:airtel:marketing:${partner}:`);
    expect(a.severity).toBe("high");
    expect(a.summary).toContain(`NG airtel marketing via Fail ${partner.slice(0, 8)}: 60% of 20 failed in the last 30 min.`);
    expect(a.summary).toContain("Mostly: The mobile network had a fault (usually). Try again later. (dlr:34).");
    expect(a.summary.length).toBeLessThanOrEqual(300);
    // Alerts belong to no business, so partner names never reach a business's view.
    expect((await db("select 1 from admin.security_alerts where detail->>'ref' like 'route-failures:%' and tenant_id is not null")).length).toBe(0);
    expect(await alerts(`route-failures:NG:glo:marketing:${quiet}:`)).toEqual([]);
    // The same hour again: no second alert for that route.
    await M.checkSmsFailures();
    expect(await alerts(`route-failures:NG:airtel:marketing:${partner}:`)).toHaveLength(1);
  });

  it("count messages no partner took as a route of their own", async () => {
    ok(await settings({}));
    const items = Array.from({ length: 12 }, (_, i) => ({ ref: randomBytes(8).toString("hex"), msisdn: `23480313${String(i).padStart(5, "0")}`,
      country: "NG", network: "other", class: "transactional", sender: "ShopNG", parts: 1, encoding: "gsm7",
      expires_at: new Date(Date.now() + 3_600_000).toISOString(), text_enc: "v1.aa.bb.cc" }));
    const [{ r }] = await asGateway<{ r: { ids: string[] } }>("select messaging.gw_accept('http', $1, $2::jsonb) r", [key, JSON.stringify(items)]);
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify(r.ids.map((id) => ({ id: Number(id), status: "failed", error_code: "1040" })))]);
    await M.checkSmsFailures();
    const [a] = await alerts("route-failures:NG:other:transactional:none:");
    expect(a.summary).toContain("NG other transactional via no partner: 100% of 12 failed");
    expect(a.summary).toContain("(1040)");
  });

  it("stay quiet when switched off", async () => {
    ok(await settings({ enabled: false }));
    await batch(12, "9mobile", quiet, "failed", "8");
    await M.checkSmsFailures();
    expect(await alerts(`route-failures:NG:9mobile:marketing:${quiet}:`)).toEqual([]);
    ok(await settings({}));
  });

  it("send yesterday's failing routes once a day, after 07:00 Lagos time", async () => {
    ok(await settings({}));
    const ids = await batch(15, "mtn", quiet, "expired", null);
    const now = new Date();
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const noonYesterday = new Date(today - 12 * 3_600_000);
    await asOwner("update messaging.messages set accepted_at = $2, release_at = $2, submitted_at = $2, done_at = $2, expires_at = $2::timestamptz + interval '1 hour' where id = any($1)",
      [ids, noonYesterday]);
    const day = noonYesterday.toISOString().slice(0, 10);
    // Earlier checks in this file ran at the real time and already claimed yesterday (with nothing over the bar).
    await asOwner("update messaging.failure_alert_settings set summary_day = null");
    expect((await M.checkSmsFailures(new Date(today + 5 * 3_600_000))).summary).toBe(false);
    expect(await alerts(`sms-failures-daily:${day}`)).toEqual([]);
    expect((await M.checkSmsFailures(new Date(today + 7 * 3_600_000))).summary).toBe(true);
    const [a] = await alerts(`sms-failures-daily:${day}`);
    expect(a.severity).toBe("medium");
    expect(a.summary).toContain(`NG mtn marketing via Fail ${quiet.slice(0, 8)} 100% of 15`);
    expect(a.summary.length).toBeLessThanOrEqual(300);
    expect((await M.checkSmsFailures(new Date(today + 8 * 3_600_000))).summary).toBe(false);
  });

  it("show failures per route to the super admin only", async () => {
    const from = new Date(Date.now() - 3_600_000), to = new Date(Date.now() + 60_000);
    const rows = ok(await M.routeFailures(admin, { from, to }));
    expect(rows.find((r) => r.partnerId === partner && r.network === "airtel")).toMatchObject({ answered: 20, failed: 12, failedPct: 60, topCode: "dlr:34", topCodeCount: 9 });
    expect((await M.routeFailures(admin, { from: to, to: from })).ok).toBe(false);
    expect((await M.routeFailures(admin, { from: new Date(Date.now() - 40 * 86_400_000), to })).ok).toBe(false);
    await expect(M.routeFailures(owner, { from, to })).rejects.toThrow(ForbiddenError);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) =>
      q.query("select * from messaging.route_failures(now() - interval '1 hour', now())"))).rejects.toThrow();
    // The burst check is for the scheduled job, never a signed-in super admin, a business or the gateway.
    await expect(withPlatform({ userId: admin.userId }, (q) => q.query("select * from messaging.failure_bursts()"))).rejects.toThrow(/scheduled check/);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("select * from messaging.failure_bursts()"))).rejects.toThrow();
    await expect(asGateway("select * from messaging.failure_bursts()")).rejects.toThrow(/permission denied/);
    await expect(asGateway("select * from messaging.route_failures(now() - interval '1 hour', now())")).rejects.toThrow(/permission denied/);
  });
});
