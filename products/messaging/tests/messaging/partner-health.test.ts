import { describe, it, expect, beforeAll } from "vitest";
import { Client } from "pg";
import { randomBytes, randomUUID } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { SYSTEM_USER_ID, withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * Partner health (step 8, sms/design/partner-connections.md): the gateway reports each partner's binds every 30
 * seconds; a partner down for over a minute, or a gateway that stops reporting, raises an alert for the super admin;
 * and sent, delivered and failed counts and report delay are rolled up per partner, network and hour.
 */

const SMS = { prove: true, launch: true, run: false, sms: true };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
async function asGateway<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}
const report = (rows: { partner_id: string; binds: number; binds_up: number }[]) =>
  asGateway("select messaging.gw_partner_status($1::jsonb)", [JSON.stringify(rows)]);
const alerts = (ref: string) => db<{ kind: string; severity: string; summary: string }>(
  "select kind, severity, summary from admin.security_alerts where kind = 'sms' and detail->>'ref' like $1", [ref + "%"]);

let partner: string, t: string, key: string;
beforeAll(async () => {
  partner = randomUUID();
  await db("insert into messaging.partners(id, name, kind, host, port, currency, status) values ($1, $2, 'smpp', 'smsc.example.test', 2775, 'NGN', 'active')",
    [partner, `Health ${partner.slice(0, 8)}`]);
  t = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  await db("with b as (insert into messaging.transactional_businesses(tenant_id) values ($1) on conflict do nothing) insert into messaging.sender_ids(tenant_id, sender, country, status, transactional, documents) values ($1, 'ShopNG', 'NG', 'approved', true, '{company_registration,sender_authorisation}')", [t]);
  await db("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values ($1, 'NG', '*', '*', 1000000)", [t]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 10, 'test top-up', 'purchase', null)", [t]);
  key = (await asOwner<{ id: string }>("insert into messaging.api_keys(tenant_id, label, prefix, secret_hash, mode) values ($1, 'k', $2, $3, 'live') returning id",
    [t, randomBytes(5).toString("hex"), randomBytes(32).toString("hex")]))[0].id;
});

describe("partner status from the gateway", () => {
  it("records when a partner went down and clears it when a bind is back", async () => {
    await report([{ partner_id: partner, binds: 2, binds_up: 0 }]);
    const [a] = await db<{ down_since: Date | null }>("select down_since from messaging.partner_status where partner_id = $1", [partner]);
    expect(a.down_since).not.toBeNull();
    await report([{ partner_id: partner, binds: 2, binds_up: 0 }]);
    const [b] = await db<{ down_since: Date }>("select down_since from messaging.partner_status where partner_id = $1", [partner]);
    expect(b.down_since).toEqual(a.down_since);
    await report([{ partner_id: partner, binds: 2, binds_up: 1 }]);
    const [c] = await db<{ down_since: Date | null; binds_up: number }>("select down_since, binds_up from messaging.partner_status where partner_id = $1", [partner]);
    expect(c).toEqual({ down_since: null, binds_up: 1 });
  });

  it("skips removed partners, refuses bad numbers and callers other than the gateway", async () => {
    // A partner removed while the gateway still held it is skipped, so the other partners' status still lands.
    const gone = randomUUID();
    await report([{ partner_id: gone, binds: 1, binds_up: 0 }, { partner_id: partner, binds: 3, binds_up: 3 }]);
    expect(await db("select 1 from messaging.partner_status where partner_id = $1", [gone])).toEqual([]);
    expect((await db<{ binds: number }>("select binds from messaging.partner_status where partner_id = $1", [partner]))[0].binds).toBe(3);
    await expect(report([{ partner_id: partner, binds: 1, binds_up: 5 }])).rejects.toThrow();
    const owner = await makeUser(t, "owner");
    await expect(withTenant({ tenantId: t, userId: owner, role: "owner" }, (q) => q.query("select messaging.gw_partner_status('[]')"))).rejects.toThrow();
    expect((await withTenant({ tenantId: t, userId: owner, role: "owner" }, (q) => q.query("select * from messaging.partner_status"))).rows).toEqual([]);
    expect((await withTenant({ tenantId: t, userId: owner, role: "owner" }, (q) => q.query("select * from messaging.partner_health"))).rows).toEqual([]);
  });

  it("refuses reports that aren't a list, are too long, or name one partner twice in a way that breaks others (S-086)", async () => {
    await expect(asGateway("select messaging.gw_partner_status('{}'::jsonb)")).rejects.toThrow(/bad report/);
    await expect(report(Array.from({ length: 501 }, () => ({ partner_id: partner, binds: 1, binds_up: 1 })))).rejects.toThrow(/bad report/);
    await expect(report([{ partner_id: "not-a-uuid", binds: 1, binds_up: 1 }])).rejects.toThrow();
    // The same partner twice in one report is taken once, not a failed report.
    await report([{ partner_id: partner, binds: 2, binds_up: 2 }, { partner_id: partner, binds: 2, binds_up: 2 }]);
  });

  it("lets only the gateway write status, and the gateway reach nothing else (S-086)", async () => {
    await expect(asGateway("select * from messaging.partner_problems()")).rejects.toThrow(/permission/);
    await expect(asGateway("select messaging.roll_partner_health()")).rejects.toThrow(/permission/);
    await expect(asGateway("select * from messaging.partner_status")).rejects.toThrow(/permission/);
    await expect(asGateway("select * from messaging.partner_health")).rejects.toThrow(/permission/);
    await expect(db("update messaging.partner_status set binds_up = 0 where partner_id = $1", [partner])).rejects.toThrow(/permission/);
    await expect(db("insert into messaging.partner_health(partner_id, network, hour) values ($1, 'mtn', now())", [partner])).rejects.toThrow(/permission/);
  });
});

/*
 * Silence is about every partner's report, so this ages all of them for [body] and puts back the times it moved
 * (only those), keeping other tests' rows as they were. With [silent] false it leaves them fresh.
 */
async function goneQuiet(body: () => Promise<void>, silent = true) {
  const before = await db<{ partner_id: string; reported_at: Date }>("select partner_id, reported_at from messaging.partner_status");
  if (silent) await asOwner("update messaging.partner_status set reported_at = now() - interval '5 minutes'");
  try { await body(); } finally {
    for (const r of before) await asOwner("update messaging.partner_status set reported_at = $2 where partner_id = $1", [r.partner_id, r.reported_at]);
  }
}

describe("partner alerts", () => {
  it("alerts once when a partner has been down for over a minute, even if it keeps dropping (S-082)", async () => {
    const goDown = async () => {
      await report([{ partner_id: partner, binds: 2, binds_up: 0 }]);
      await asOwner("update messaging.partner_status set down_since = now() - interval '2 minutes' where partner_id = $1", [partner]);
    };
    await goDown();
    await M.checkSmsPartners();
    await M.checkSmsPartners();
    // Back up, then down again: still the one open alert.
    await report([{ partner_id: partner, binds: 2, binds_up: 2 }]);
    await goDown();
    await M.checkSmsPartners();
    const a = await alerts(`partner-down:${partner}`);
    expect(a).toHaveLength(1);
    expect(a[0].severity).toBe("high");
    await report([{ partner_id: partner, binds: 2, binds_up: 2 }]);
  });

  it("still alerts when the roll-up can't run (S-081)", async () => {
    await goneQuiet(async () => {
      // Another tick holds the roll-up: the alert is raised all the same, and the roll-up is skipped.
      const c = new Client({ connectionString: process.env.DATABASE_URL });
      await c.connect();
      try {
        await c.query("begin");
        await c.query("select pg_advisory_xact_lock(hashtext('messaging.roll_partner_health'))");
        await asOwner("update messaging.partner_health set rolled_at = now() - interval '2 hours'");
        await report([{ partner_id: partner, binds: 2, binds_up: 0 }]);
        await asOwner("update messaging.partner_status set down_since = now() - interval '2 minutes' where partner_id = $1", [partner]);
        await asOwner("update admin.security_alerts set status = 'closed' where kind = 'sms' and detail->>'ref' = $1", [`partner-down:${partner}`]);
        const r = await M.checkSmsPartners();
        expect(r.rolled).toBe(-1);
        expect(r.alerts).toBeGreaterThanOrEqual(1);
      } finally { await c.query("rollback"); await c.end(); }
    }, false);
    await report([{ partner_id: partner, binds: 2, binds_up: 2 }]);
  });

  it("alerts when an active partner isn't being connected at all (S-083)", async () => {
    const quiet = randomUUID();
    await db("insert into messaging.partners(id, name, kind, host, port, currency, status) values ($1, $2, 'smpp', 'smsc.example.test', 2775, 'NGN', 'active')",
      [quiet, `Quiet ${quiet.slice(0, 8)}`]);
    await asOwner("update messaging.partners set created_at = now() - interval '10 minutes', updated_at = now() - interval '10 minutes' where id = $1", [quiet]);
    await report([{ partner_id: partner, binds: 2, binds_up: 2 }]);
    await M.checkSmsPartners();
    expect(await alerts(`partner-unreported:${quiet}`)).toHaveLength(1);
    await db("update messaging.partners set status = 'paused' where id = $1", [quiet]);
  });

  it("alerts when the gateway stops reporting while partners are active", async () => {
    await goneQuiet(async () => {
      await M.checkSmsPartners();
      expect((await alerts("gateway-silent")).length).toBeGreaterThanOrEqual(1);
    });
  });

  it("is for the scheduled check only", async () => {
    const person = await makeUser(null, "super_admin");
    await expect(withPlatform({ userId: person }, (q) => q.query("select * from messaging.partner_problems()"))).rejects.toThrow(/scheduled/);
    await expect(withPlatform({ userId: person }, (q) => q.query("select messaging.roll_partner_health()"))).rejects.toThrow(/scheduled/);
  });
});

describe("partner health per hour", () => {
  it("counts sent, delivered and failed messages and the report delay per partner, network and hour", async () => {
    const ids: string[] = [];
    for (const n of ["2348031234567", "2348031234568", "2348021234567"]) {
      const [{ r }] = await asGateway<{ r: { ids: string[] } }>("select messaging.gw_accept('http', $1, $2::jsonb) r", [key, JSON.stringify([{
        ref: randomBytes(8).toString("hex"), msisdn: n, country: "NG", network: n.startsWith("234803") ? "mtn" : "airtel", class: "transactional",
        sender: "ShopNG", parts: 1, encoding: "gsm7", expires_at: new Date(Date.now() + 3_600_000).toISOString(), text_enc: "v1.aa.bb.cc" }])]);
      ids.push(String(r.ids[0]));
    }
    // The partner took all three (its reference is recorded)...
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify(ids.map((id) => ({ id: Number(id), status: "submitted", partner_id: partner, partner_ref: `h${id}` })))]);
    // ...and a fourth it refused (no reference: passed on, never its own) doesn't count against it (S-084).
    const [{ r: r4 }] = await asGateway<{ r: { ids: string[] } }>("select messaging.gw_accept('http', $1, $2::jsonb) r", [key, JSON.stringify([{
      ref: randomBytes(8).toString("hex"), msisdn: "2348031234569", country: "NG", network: "mtn", class: "transactional",
      sender: "ShopNG", parts: 1, encoding: "gsm7", expires_at: new Date(Date.now() + 3_600_000).toISOString(), text_enc: "v1.aa.bb.cc" }])]);
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id: Number(r4.ids[0]), status: "failed", partner_id: partner }])]);
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id: Number(ids[0]), status: "delivered" }, { id: Number(ids[1]), status: "failed" }])]);
    // An earlier tick may have rolled up within the hour; this test wants a fresh one.
    await asOwner("update messaging.partner_health set rolled_at = now() - interval '2 hours'");
    await withPlatform({ userId: SYSTEM_USER_ID }, (q) => q.query("select messaging.roll_partner_health()"));
    const rows = await db<{ network: string; sent: number; delivered: number; failed: number }>(
      "select network, sent, delivered, failed from messaging.partner_health where partner_id = $1 order by network", [partner]);
    expect(rows).toEqual([{ network: "airtel", sent: 1, delivered: 0, failed: 0 }, { network: "mtn", sent: 2, delivered: 1, failed: 1 }]);
    // Within the hour a second roll-up is skipped; forced, it gives the same numbers, not double.
    expect((await withPlatform({ userId: SYSTEM_USER_ID }, (q) => q.query<{ n: number }>("select messaging.roll_partner_health() n"))).rows[0].n).toBe(-1);
    await asOwner("update messaging.partner_health set rolled_at = now() - interval '2 hours'");
    await withPlatform({ userId: SYSTEM_USER_ID }, (q) => q.query("select messaging.roll_partner_health()"));
    const [mtn] = await db<{ sent: number }>("select sent from messaging.partner_health where partner_id = $1 and network = 'mtn'", [partner]);
    expect(mtn.sent).toBe(2);
  });
});
