import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { Client } from "pg";
import { randomBytes, randomUUID } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/permissions";
import { SYSTEM_USER_ID, withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * Automatic demotion of weak partners (step 8, sms/design/routing-and-failover.md): after the hourly roll-up, an
 * active partner that delivered less than the bar of its answered messages over the window, on enough messages, is
 * demoted (after every healthy partner on its routes), audited and alerted. A demoted partner back above the bar is
 * reported, never put back on its own. A drop across every partner demotes nobody.
 *
 * Figures are written straight into partner_health three hours back: inside the 3-hour window, and outside the
 * hours the roll-up works out again (the last two and the current one), so the roll-up leaves them alone.
 */

const meta = { ip: "203.0.113.9", userAgent: "vitest demotion" };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const system = <T = Record<string, unknown>>(sql: string) => withPlatform({ userId: SYSTEM_USER_ID }, async (q) => (await q.query(sql)).rows as T[]);
const alerts = (ref: string) => db<{ severity: string; summary: string }>(
  "select severity, summary from admin.security_alerts where kind = 'sms' and detail->>'ref' like $1", [ref + "%"]);

let good: string, weak: string, weak2: string, admin: { userId: string; tenantId: null; role: "super_admin" };
const partner = async (label: string) => {
  const id = randomUUID();
  await db(`insert into messaging.partners(id, name, kind, host, port, tls, system_id, currency, status)
            values ($1, $2, 'smpp', 'smsc.example.test', 2775, true, 'plgw', 'NGN', 'active')`, [id, `${label} ${id.slice(0, 8)}`]);
  // A password is set (the app can't write one itself in an expression; the owner can), so savePartner keeps its status.
  await asOwner("update messaging.partners set credentials_enc = 'v1.a.b.c' where id = $1", [id]);
  return id;
};
/** Puts [answered] messages for the partner [hoursBack] whole UTC hours ago, [pct] percent of them delivered. */
const figures = (id: string, hoursBack: number, answered: number, pct: number) =>
  asOwner(`insert into messaging.partner_health(partner_id, network, hour, sent, delivered, failed)
           values ($1, 'mtn', date_trunc('hour', now(), 'UTC') - make_interval(hours => $2), $3, $4, $5)
           on conflict (partner_id, network, hour) do update set sent = excluded.sent, delivered = excluded.delivered, failed = excluded.failed`,
    [id, hoursBack, answered, Math.round(answered * pct / 100), answered - Math.round(answered * pct / 100)]);
/** Runs the scheduled partner check with a fresh roll-up (an earlier tick may have rolled up within the hour). */
const check = async () => {
  await asOwner("update messaging.partner_health set rolled_at = now() - interval '2 hours'");
  return M.checkSmsPartners();
};
const statusOf = async (id: string) => (await db<{ status: string; demoted_at: Date | null; updated_at: Date }>(
  "select status, demoted_at, updated_at from messaging.partners where id = $1", [id]))[0];

beforeAll(async () => {
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  good = await partner("Good");
  weak = await partner("Weak");
  weak2 = await partner("Weak2");
});
beforeEach(async () => {
  await asOwner("delete from messaging.partner_health where partner_id = any($1::uuid[])", [[good, weak, weak2]]);
  await asOwner("update messaging.partners set status = 'active', demoted_at = null, restored_at = null where id = any($1::uuid[])", [[good, weak, weak2]]);
  await asOwner("update messaging.demotion_settings set enabled = true, bar_pct = 80, min_answered = 200, window_hours = 3");
});
afterAll(async () => {
  // Paused, so their figures and status never touch other tests' checks.
  await asOwner("update messaging.partners set status = 'paused' where id = any($1::uuid[])", [[good, weak, weak2]]);
  await asOwner("update messaging.demotion_settings set enabled = true, bar_pct = 80, min_answered = 200, window_hours = 3");
});

describe("automatic demotion", () => {
  it("demotes a partner below the bar, audits it, alerts once and keeps its binds (no rebind)", async () => {
    await figures(good, 3, 100_000, 97);
    await figures(weak, 3, 1_000, 50);
    const before = await statusOf(weak);
    // Another file's tick may hold the roll-up lock for a moment; try again rather than skip.
    let r = await check();
    for (let i = 0; r.rolled < 0 && i < 5; i++) { await new Promise((f) => setTimeout(f, 200)); r = await check(); }
    expect(r.rolled).toBeGreaterThanOrEqual(0);
    expect(r.demoted).toBeGreaterThanOrEqual(1);
    const after = await statusOf(weak);
    expect(after.status).toBe("demoted");
    expect(after.demoted_at).not.toBeNull();
    // updated_at is what the gateway reads as "rebind"; demotion only changes the order.
    expect(after.updated_at.getTime()).toBe(before.updated_at.getTime());
    expect((await statusOf(good)).status).toBe("active");
    const a = await alerts(`partner-demoted:${weak}`);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ severity: "high" });
    expect(a[0].summary).toContain("50");
    const [log] = await db<{ action: string; actor_user_id: string; metadata: { automatic: boolean } }>(
      "select action, actor_user_id, metadata from platform.audit_log where target_id = $1 and action = 'sms.partner_demoted'", [weak]);
    expect(log).toMatchObject({ actor_user_id: SYSTEM_USER_ID, metadata: { automatic: true } });
    // Already demoted: not demoted (or alerted) again.
    await check();
    expect(await alerts(`partner-demoted:${weak}`)).toHaveLength(1);
  });

  it("leaves a partner alone on too few messages, above the bar, with nothing answered, or when only the current hour is bad", async () => {
    await figures(weak2, 3, 0, 0); // sent, nothing answered yet: no division by zero
    await figures(good, 3, 100_000, 97);
    await figures(weak, 3, 150, 10); // under min_answered
    await figures(weak, 0, 5_000, 0); // the current hour is still filling and never counts
    const [r] = await system<{ n: number }>("select count(*)::int n from messaging.demote_weak_partners() where partner_id is not null");
    expect(r.n).toBe(0);
    expect((await statusOf(weak)).status).toBe("active");
    await figures(weak, 3, 1_000, 85);
    await system("select * from messaging.demote_weak_partners()");
    expect((await statusOf(weak)).status).toBe("active");
  });

  it("demotes nobody when the other partners on its networks are below the bar too, and says so", async () => {
    await figures(good, 3, 1_000, 70);
    await figures(weak, 3, 1_000_000, 30);
    const rows = (await system<{ action: string; partner_id: string }>("select action, partner_id from messaging.demote_weak_partners()"))
      .filter((x) => [good, weak].includes(x.partner_id));
    expect(rows.map((x) => x.action)).toEqual(["all_low", "all_low"]);
    expect((await statusOf(weak)).status).toBe("active");
    expect((await statusOf(good)).status).toBe("active");
  });

  it("judges a big weak partner against its peers, not against a pool it dominates (S-103)", async () => {
    await figures(good, 3, 1_000, 97);
    await figures(weak, 3, 1_000_000, 50);
    await system("select * from messaging.demote_weak_partners()");
    expect((await statusOf(weak)).status).toBe("demoted");
    expect((await statusOf(good)).status).toBe("active");
  });

  it("judges each network on its own: a bad day on one network lowers its peers alike (S-103)", async () => {
    // Weak carries only airtel, where everyone is doing badly; good carries mtn, where all is well.
    await figures(good, 3, 100_000, 97);
    await asOwner(`insert into messaging.partner_health(partner_id, network, hour, sent, delivered, failed)
                   values ($1, 'airtel', date_trunc('hour', now(), 'UTC') - interval '3 hours', 1000, 500, 500),
                          ($2, 'airtel', date_trunc('hour', now(), 'UTC') - interval '3 hours', 1000, 550, 450)`, [weak, weak2]);
    const rows = (await system<{ action: string; partner_id: string }>("select action, partner_id from messaging.demote_weak_partners()"))
      .filter((x) => [weak, weak2].includes(x.partner_id));
    expect(rows.every((x) => x.action === "all_low")).toBe(true);
    expect((await statusOf(weak)).status).toBe("active");
  });

  it("demotes one partner an hour at most, and never the last healthy partner on a route (S-102)", async () => {
    await figures(good, 3, 100_000, 97);
    await figures(weak, 3, 1_000, 40);
    await figures(weak2, 3, 1_000, 50);
    const rows = (await system<{ action: string; partner_id: string }>("select action, partner_id from messaging.demote_weak_partners()"))
      .filter((x) => x.action === "demoted");
    expect(rows.map((x) => x.partner_id)).toEqual([weak]); // the weakest first, and only it
    expect((await statusOf(weak2)).status).toBe("active");
    // weak2 is now the only active partner left on a route: it stays.
    await asOwner("update messaging.partners set status = 'active', demoted_at = null where id = $1", [weak]);
    await asOwner("update messaging.partners set status = 'demoted', demoted_at = now() where id = $1", [weak]);
    const route = (await db<{ id: string }>(
      "insert into messaging.routes(country, network, class, partner_ids) values ('ZZ', 'mtn', 'marketing', $1) returning id", [[weak, weak2]]))[0]?.id;
    try {
      await system("select * from messaging.demote_weak_partners()");
      expect((await statusOf(weak2)).status).toBe("active");
    } finally { await db("delete from messaging.routes where id = $1", [route]); }
  });

  it("reports a demoted partner back above the bar, but never puts it back by itself", async () => {
    await asOwner("update messaging.partners set status = 'demoted', demoted_at = now() - interval '3 hours' where id = $1", [weak]);
    await figures(good, 3, 100_000, 97);
    await figures(weak, 1, 100, 95);
    const rows = await system<{ action: string; partner_id: string }>("select action, partner_id from messaging.demote_weak_partners()");
    expect(rows).toContainEqual(expect.objectContaining({ action: "recovered", partner_id: weak }));
    expect((await statusOf(weak)).status).toBe("demoted");
    // Under 20 answered messages in that hour: too few to call it recovered.
    await figures(weak, 1, 10, 100);
    const again = await system<{ partner_id: string }>("select partner_id from messaging.demote_weak_partners() where action = 'recovered'");
    expect(again.map((x) => x.partner_id)).not.toContain(weak);
  });

  it("starts a partner the super admin put back afresh, so the hours that demoted it don't demote it again", async () => {
    await figures(good, 3, 100_000, 97);
    await figures(weak, 3, 1_000, 50);
    await system("select * from messaging.demote_weak_partners()");
    expect((await statusOf(weak)).status).toBe("demoted");
    // Demoted automatically: the gateway gives it the recovery trickle.
    expect((await asOwner<{ t: boolean }>("select (e->>'trickle')::boolean t from jsonb_array_elements(messaging.gw_config()->'partners') e where e->>'id' = $1", [weak]))[0].t).toBe(true);
    const p = { name: `Weak ${weak.slice(0, 8)}`, kind: "smpp", host: "smsc.example.test", port: 2775, tls: true, systemId: "plgw",
      binds: 1, tps: 10, windowSize: 10, currency: "NGN" };
    ok(await M.savePartner(admin, meta, { ...p, partnerId: weak, status: "active" }));
    const [row] = await db<{ status: string; demoted_at: Date | null; restored_at: Date | null }>(
      "select status, demoted_at, restored_at from messaging.partners where id = $1", [weak]);
    expect(row.status).toBe("active");
    expect(row.demoted_at).toBeNull();
    expect(row.restored_at).not.toBeNull();
    await system("select * from messaging.demote_weak_partners()");
    expect((await statusOf(weak)).status).toBe("active");
    // Demoted by hand: recorded with its time like an automatic one, and the old status is in the audit entry.
    ok(await M.savePartner(admin, meta, { ...p, partnerId: weak, status: "demoted" }));
    expect((await statusOf(weak)).demoted_at).not.toBeNull();
    const [log] = await db<{ metadata: { wasStatus: string } }>(
      "select metadata from platform.audit_log where target_id = $1 and action = 'sms.partner_changed' order by id desc limit 1", [weak]);
    expect(log.metadata.wasStatus).toBe("active");
    // By hand means no recovery trickle for it in the gateway's config, and a pause keeps that (S-105).
    const trickle = async () => (await asOwner<{ t: boolean | null }>(
      "select (e->>'trickle')::boolean t from jsonb_array_elements(messaging.gw_config()->'partners') e where e->>'id' = $1", [weak]))[0]?.t;
    expect(await trickle()).toBe(false);
    ok(await M.savePartner(admin, meta, { ...p, partnerId: weak, status: "paused" }));
    expect((await db<{ h: boolean }>("select demoted_by_hand h from messaging.partners where id = $1", [weak]))[0].h).toBe(true);
    ok(await M.savePartner(admin, meta, { ...p, partnerId: weak, status: "active" }));
    expect((await db<{ h: boolean }>("select demoted_by_hand h from messaging.partners where id = $1", [weak]))[0].h).toBe(false);
    // Demoted, paused, then turned on again: still counts as put back, so it starts afresh (S-104).
    ok(await M.savePartner(admin, meta, { ...p, partnerId: weak, status: "paused" }));
    ok(await M.savePartner(admin, meta, { ...p, partnerId: weak, status: "active" }));
    await system("select * from messaging.demote_weak_partners()");
    expect((await statusOf(weak)).status).toBe("active");
  });

  it("doesn't demote a partner whose failures come from one business's messages (S-102)", async () => {
    const SMS = { prove: true, launch: true, run: false, sms: true };
    const gw = async (sql: string, args: unknown[]) => {
      const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
      await c.connect();
      try { return (await c.query(sql, args)).rows; } finally { await c.end(); }
    };
    /** [n] messages from a new business through [via], answered [status], submitted 3 whole hours back. */
    const traffic = async (n: number, via: string, status: string) => {
      const t = await makeTenant();
      await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
      await db("with b as (insert into messaging.transactional_businesses(tenant_id) values ($1) on conflict do nothing) insert into messaging.sender_ids(tenant_id, sender, country, status, transactional, documents) values ($1, 'ShopNG', 'NG', 'approved', true, '{company_registration,sender_authorisation}')", [t]);
      await db("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values ($1, 'NG', '*', '*', 1000)", [t]);
      await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 10, 'test top-up', 'purchase', null)", [t]);
      const key = (await asOwner<{ id: string }>("insert into messaging.api_keys(tenant_id, label, prefix, secret_hash, mode) values ($1, 'k', $2, $3, 'live') returning id",
        [t, randomBytes(5).toString("hex"), randomBytes(32).toString("hex")]))[0].id;
      const items = Array.from({ length: n }, (_, i) => ({ ref: randomBytes(8).toString("hex"), msisdn: `23480314${String(i).padStart(5, "0")}`,
        country: "NG", network: "mtn", class: "marketing", sender: "ShopNG", parts: 1, encoding: "gsm7",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(), text_enc: "v1.aa.bb.cc" }));
      const [{ r }] = await gw("select messaging.gw_accept('http', $1, $2::jsonb) r", [key, JSON.stringify(items)]);
      const ids = (r as { ids: string[] }).ids.map(Number);
      await gw("select messaging.gw_mark($1::jsonb)", [JSON.stringify(ids.map((id) => ({ id, status: "submitted", partner_id: via, partner_ref: `d${id}` })))]);
      await gw("select messaging.gw_mark($1::jsonb)", [JSON.stringify(ids.map((id) => ({ id, status })))]);
      await asOwner("update messaging.messages set submitted_at = date_trunc('hour', now(), 'UTC') - interval '170 minutes' where id = any($1)", [ids]);
    };
    await figures(good, 3, 100_000, 97);
    await figures(weak, 3, 550, 45);
    await traffic(300, weak, "failed");     // one business's dead list
    await traffic(250, weak, "delivered");  // everyone else's messages arrive
    const rows = await system<{ action: string; partner_id: string }>("select action, partner_id::text from messaging.demote_weak_partners()");
    expect(rows.filter((x) => x.partner_id === weak).map((x) => x.action)).toEqual(["one_business"]);
    expect((await statusOf(weak)).status).toBe("active");
    // A second business failing the same way: the partner is weak on more than one business's messages, so it goes.
    await traffic(300, weak, "failed");
    const again = await system<{ action: string; partner_id: string }>("select action, partner_id::text from messaging.demote_weak_partners()");
    expect(again.filter((x) => x.partner_id === weak).map((x) => x.action)).toEqual(["demoted"]);
  });

  it("does nothing when switched off", async () => {
    await figures(good, 3, 100_000, 97);
    await figures(weak, 3, 1_000, 50);
    ok(await M.setDemotionSettings(admin, meta, { enabled: false, barPct: 80, minAnswered: 200, windowHours: 3 }));
    expect(await system("select * from messaging.demote_weak_partners()")).toEqual([]);
    expect((await statusOf(weak)).status).toBe("active");
  });
});

describe("demotion settings and access", () => {
  it("only the super admin reads and changes the bar, with checks and an audit entry", async () => {
    const t = await makeTenant();
    const owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" as const };
    await expect(M.setDemotionSettings(owner, meta, { enabled: true, barPct: 50, minAnswered: 200, windowHours: 3 })).rejects.toThrow(ForbiddenError);
    await expect(M.demotionSettings(owner)).rejects.toThrow(ForbiddenError);
    expect((await M.setDemotionSettings(admin, meta, { enabled: true, barPct: 100, minAnswered: 200, windowHours: 3 })).ok).toBe(false);
    expect((await M.setDemotionSettings(admin, meta, { enabled: true, barPct: 80, minAnswered: 5, windowHours: 3 })).ok).toBe(false);
    expect((await M.setDemotionSettings(admin, meta, { enabled: true, barPct: 80, minAnswered: 200, windowHours: 48 })).ok).toBe(false);
    ok(await M.setDemotionSettings(admin, meta, { enabled: true, barPct: 75, minAnswered: 300, windowHours: 2 }));
    expect(await M.demotionSettings(admin)).toEqual({ enabled: true, barPct: 75, minAnswered: 300, windowHours: 2 });
    const [log] = await db<{ metadata: { was: { bar_pct: number }; now: { barPct: number } } }>(
      "select metadata from platform.audit_log where action = 'sms.demotion_settings_changed' and actor_user_id = $1 order by id desc limit 1", [admin.userId]);
    expect(log.metadata.now.barPct).toBe(75);
  });

  it("is run by the scheduled check only; the gateway and a business can't touch it", async () => {
    await expect(withPlatform({ userId: admin.userId }, (q) => q.query("select * from messaging.demote_weak_partners()"))).rejects.toThrow(/scheduled/);
    const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
    await c.connect();
    try {
      await expect(c.query("select * from messaging.demote_weak_partners()")).rejects.toThrow(/permission denied/);
      await expect(c.query("select * from messaging.demotion_settings")).rejects.toThrow(/permission denied/);
    } finally { await c.end(); }
    // A business context sees no settings row (platform-only).
    const t = await makeTenant();
    const seen = await withTenant({ tenantId: t, userId: await makeUser(t, "owner"), role: "owner" }, (q) => q.query("select * from messaging.demotion_settings"));
    expect(seen.rows).toHaveLength(0);
  });
});
