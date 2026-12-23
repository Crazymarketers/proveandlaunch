import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "pg";
import { randomBytes } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * Countries each business may send to and traffic spikes (migration 0114, IND-024, SMS pumping): a business sends
 * only to the countries open to all and the ones the super admin opened for it, refused before anything is charged;
 * the hourly check finds a number range getting far more texts than usual.
 */

const meta = { ip: "203.0.113.9", userAgent: "vitest traffic guard" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
async function asGateway<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}
const digits = (n: number) => Array.from(randomBytes(n), (b) => String(b % 10)).join("");

let t: string, owner: Actor, admin: Actor, key: string, before: { open_to_all: string[]; spike_min: number; spike_ratio: number };

/** Sends [msisdns] in one batch to [country] from the business's approved sender, as the gateway does. */
async function send(country: string, msisdns: string[]): Promise<{ ok: boolean; code?: string }> {
  const [{ r }] = await asGateway<{ r: { ok: boolean; code?: string } }>("select messaging.gw_accept('http', $1, $2::jsonb) r", [key, JSON.stringify(msisdns.map((msisdn) => ({
    ref: randomBytes(8).toString("hex"), msisdn, country, network: "mtn", class: "transactional", sender: "AcmeGuard", parts: 1, encoding: "gsm7",
    expires_at: new Date(Date.now() + 3_600_000).toISOString(), text_enc: "v1.aa.bb.cc" })))]);
  return r;
}

beforeAll(async () => {
  t = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  await db("insert into messaging.transactional_businesses(tenant_id) values ($1) on conflict do nothing", [t]);
  for (const c of ["NG", "GH"]) {
    await db("insert into messaging.sender_ids(tenant_id, sender, country, status, transactional, documents) values ($1, 'AcmeGuard', $2, 'approved', true, '{company_registration,sender_authorisation}')", [t, c]);
    await db("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values ($1, $2, '*', '*', 1000000)", [t, c]);
  }
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 200, 'test top-up', 'purchase', null)", [t]);
  key = (await asOwner<{ id: string }>("insert into messaging.api_keys(tenant_id, label, prefix, secret_hash, mode) values ($1, 'k', $2, $3, 'live') returning id",
    [t, randomBytes(5).toString("hex"), randomBytes(32).toString("hex")]))[0].id;
  [before] = await db<typeof before>("select open_to_all, spike_min, spike_ratio from messaging.traffic_guard");
});

afterAll(async () => {
  await asOwner("update messaging.traffic_guard set open_to_all = $1, spike_min = $2, spike_ratio = $3", [before.open_to_all, before.spike_min, before.spike_ratio]);
});

describe("countries a business may send to", () => {
  it("start with Nigeria for everyone; other countries are refused before anything is charged", async () => {
    expect((await M.trafficGuard(admin)).openToAll).toContain("NG");
    expect(await send("NG", ["23480" + digits(8)])).toMatchObject({ ok: true });
    const balance = async () => (await db<{ n: string }>("select coalesce(sum(delta), 0)::text n from billing.credit_ledger where tenant_id = $1", [t]))[0].n;
    const was = await balance();
    expect(await send("GH", ["23324" + digits(7)])).toMatchObject({ ok: false, code: "country_closed" });
    expect(await balance()).toBe(was);
  });

  it("are opened and closed for one business by the super admin only, with a reason, audited", async () => {
    await expect(M.setBusinessCountry(owner, meta, { tenantId: t, country: "GH", open: true, reason: "Customers in Accra" })).rejects.toThrow(ForbiddenError);
    expect((await M.setBusinessCountry(admin, meta, { tenantId: t, country: "GH", open: true })).ok).toBe(false);
    ok(await M.setBusinessCountry(admin, meta, { tenantId: t, country: "gh", open: true, reason: "Customers in Accra" }));
    expect((await send("GH", ["23324" + digits(7)])).ok).toBe(true);
    expect((await M.trafficGuard(admin)).opened.find((o) => o.tenantId === t)).toMatchObject({ country: "GH", reason: "Customers in Accra" });
    // The business can see its own list but not change it.
    const own = await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, async (q) => {
      const rows = (await q.query("select country from messaging.business_countries where tenant_id = $1", [t])).rows;
      await q.query("delete from messaging.business_countries where tenant_id = $1", [t]);
      return rows;
    });
    expect(own).toEqual([{ country: "GH" }]);
    expect((await M.trafficGuard(admin)).opened.some((o) => o.tenantId === t)).toBe(true);
    ok(await M.setBusinessCountry(admin, meta, { tenantId: t, country: "GH", open: false }));
    expect(await send("GH", ["23324" + digits(7)])).toMatchObject({ ok: false, code: "country_closed" });
    expect((await db("select 1 from platform.audit_log where action in ('sms.business_country_opened', 'sms.business_country_closed') and target_id = $1", [t])).length).toBe(2);
  });

  it("open to everyone are changed by the super admin, never emptied, and a new one needs a reason", async () => {
    await expect(M.setTrafficGuard(owner, meta, { openToAll: ["NG"], spikeMin: 200, spikeRatio: 10 })).rejects.toThrow(ForbiddenError);
    expect((await M.setTrafficGuard(admin, meta, { openToAll: [], spikeMin: 200, spikeRatio: 10 })).ok).toBe(false);
    expect((await M.setTrafficGuard(admin, meta, { openToAll: ["NG", "GH"], spikeMin: 200, spikeRatio: 10 })).ok).toBe(false);
    ok(await M.setTrafficGuard(admin, meta, { openToAll: ["NG", "GH"], spikeMin: 200, spikeRatio: 10, reason: "Launching in Ghana" }));
    expect((await send("GH", ["23324" + digits(7)])).ok).toBe(true);
    ok(await M.setTrafficGuard(admin, meta, { openToAll: before.open_to_all, spikeMin: before.spike_min, spikeRatio: before.spike_ratio }));
    expect((await db("select 1 from platform.audit_log where action = 'sms.traffic_guard_set'")).length).toBeGreaterThanOrEqual(2);
  });
});

describe("traffic spikes", () => {
  it("raise one alert for a number range far over its usual hour, from the scheduled job only", async () => {
    ok(await M.setTrafficGuard(admin, meta, { openToAll: before.open_to_all, spikeMin: 20, spikeRatio: 10 }));
    // 25 texts to one 6-digit range the business never used.
    const range = "2348" + digits(2);
    expect((await send("NG", Array.from({ length: 25 }, () => range + digits(7)))).ok).toBe(true);
    // A super admin's session can't run it; only the scheduled job (the system user).
    await expect(withPlatform({ userId: admin.userId }, (q) => q.query("select * from messaging.traffic_spikes()"))).rejects.toThrow(/scheduled job/);
    await asOwner("update messaging.traffic_guard set checked_at = null");
    expect((await M.checkSmsTrafficSpikes()).alerts).toBeGreaterThanOrEqual(1);
    const [a] = await db<{ summary: string }>("select summary from admin.security_alerts where kind = 'sms' and detail->>'ref' like $1", [`sms-spike:${t}:NG:${range}:%`]);
    expect(a.summary).toContain(`+${range}`);
    expect(a.summary).not.toMatch(new RegExp(`${range}\\d{7}`));
    // Within the hour the check doesn't run again.
    expect((await M.checkSmsTrafficSpikes()).alerts).toBe(0);
  });
});
