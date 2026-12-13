import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import * as M from "@/modules/messaging";
import { ForbiddenError } from "@/modules/identity/permissions";
import { Client } from "pg";
import { randomBytes, randomUUID } from "node:crypto";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../helpers/fixtures";
import { SYSTEM_USER_ID, withPlatform } from "@/shared/db/tenant";

/*
 * One re-send through another partner (step 8, sms/design/routing-and-failover.md, Failover): a transactional or
 * one-time-code message with no report after its class's wait is taken once (messaging.gw_resend_due), sent through
 * another partner by the gateway, and recorded there with gw_mark. Reports from the first partner still find it, but
 * only its "delivered" counts. Marketing is never re-sent.
 */

const SMS = { prove: true, launch: true, run: false, sms: true };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
async function asGateway<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}

let first: string, second: string, t: string, key: string;
beforeAll(async () => {
  first = randomUUID(); second = randomUUID();
  for (const id of [first, second])
    await db("insert into messaging.partners(id, name, kind, host, port, currency, status) values ($1, $2, 'smpp', 'smsc.example.test', 2775, 'NGN', 'active')",
      [id, `Resend ${id.slice(0, 8)}`]);
  t = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  await db("with b as (insert into messaging.transactional_businesses(tenant_id) values ($1) on conflict do nothing) insert into messaging.sender_ids(tenant_id, sender, country, status, transactional, documents) values ($1, 'BankNG', 'NG', 'approved', true, '{company_registration,sender_authorisation}')", [t]);
  await db("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values ($1, 'NG', '*', '*', 1000000)", [t]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 100, 'test top-up', 'purchase', null)", [t]);
  // OTP is allowed per key by the platform only (classes is platform-managed); this key may send all three.
  key = (await db<{ id: string }>("insert into messaging.api_keys(tenant_id, label, prefix, secret_hash, mode, classes) values ($1, 'k', $2, $3, 'live', '{otp,transactional,marketing}') returning id",
    [t, randomBytes(5).toString("hex"), randomBytes(32).toString("hex")]))[0].id;
});

beforeEach(async () => { await asOwner("update messaging.resend_settings set enabled = true, max_per_hour = 100000"); });
afterAll(async () => { await asOwner("update messaging.resend_settings set enabled = true, max_per_hour = 500"); });

/** Accepts one message of [cls], marks it submitted at [first] [minutesAgo] minutes back, and returns its id. */
async function sent(cls: string, minutesAgo: number, withRef = true): Promise<number> {
  const [{ r }] = await asGateway<{ r: { ids: string[] } }>("select messaging.gw_accept('http', $1, $2::jsonb) r", [key, JSON.stringify([{
    ref: randomBytes(8).toString("hex"), msisdn: "2348031234567", country: "NG", network: "mtn", class: cls,
    sender: "BankNG", parts: 1, encoding: "gsm7", expires_at: new Date(Date.now() + 86_400_000).toISOString(), text_enc: "v1.aa.bb.cc" }])]);
  const id = Number(r.ids[0]);
  await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "submitted", partner_id: first,
    ...(withRef ? { partner_ref: `f${id}`, cost_milli_minor: 2000, cost_currency: "NGN" } : {}) }])]);
  await asOwner("update messaging.messages set submitted_at = now() - make_interval(mins => $2) where id = $1", [id, minutesAgo]);
  return id;
}
const due = async () => (await asGateway<{ id: string; first_partner_id: string; text_enc: string }>(
  "select id::text, first_partner_id::text, text_enc from messaging.gw_resend_due(500)")).filter((x) => x.first_partner_id === first);
const status = async (id: number) => (await asOwner<{ status: string }>("select status from messaging.messages where id = $1", [id]))[0].status;

describe("one re-send through another partner", () => {
  it("takes a transactional message with no report after 10 minutes, once, with its text and the partner to avoid", async () => {
    const id = await sent("transactional", 11);
    const got = await due();
    expect(got.map((x) => Number(x.id))).toContain(id);
    expect(got.find((x) => Number(x.id) === id)).toMatchObject({ first_partner_id: first, text_enc: "v1.aa.bb.cc" });
    // Never taken twice.
    expect((await due()).map((x) => Number(x.id))).not.toContain(id);
    const [kept] = await asOwner<{ first_partner_ref: string; first_cost_milli_minor: string }>(
      "select first_partner_ref, first_cost_milli_minor::text from messaging.message_resends where message_id = $1", [id]);
    expect(kept).toEqual({ first_partner_ref: `f${id}`, first_cost_milli_minor: "2000" });
  });

  it("leaves marketing, recent, old, answered and never-taken messages alone; OTP waits only 2 minutes", async () => {
    const marketing = await sent("marketing", 30);
    const recent = await sent("transactional", 5);
    const old = await sent("transactional", 7 * 60);
    const noRef = await sent("transactional", 30, false);
    const answered = await sent("transactional", 30);
    await asGateway("select * from messaging.gw_report($1, $2, 'delivered', null)", [first, `f${answered}`]);
    const otp = await sent("otp", 3);
    const ids = (await due()).map((x) => Number(x.id));
    expect(ids).toContain(otp);
    for (const x of [marketing, recent, old, noRef, answered]) expect(ids).not.toContain(x);
  });

  it("moves the message to the second partner; the first's failure no longer counts, its delivery does until an answer", async () => {
    const id = await sent("transactional", 15);
    expect((await due()).map((x) => Number(x.id))).toContain(id);
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "submitted", partner_id: second, partner_ref: `s${id}`, cost_milli_minor: 2500, cost_currency: "NGN" }])]);
    const [route] = await asOwner<{ partner_id: string; attempts: number }>("select partner_id::text, attempts from messaging.message_routes where message_id = $1", [id]);
    expect(route).toEqual({ partner_id: second, attempts: 2 });
    // The first partner's late failure: ignored, the second partner decides.
    expect(await asGateway("select * from messaging.gw_report($1, $2, 'failed', '1')", [first, `f${id}`])).toHaveLength(0);
    expect(await status(id)).toBe("submitted");
    // The first partner delivers after all, before the second answers: that settles it, once (one receipt).
    expect(await asGateway("select * from messaging.gw_report($1, $2, 'delivered', null)", [first, `f${id}`])).toHaveLength(1);
    expect(await status(id)).toBe("delivered");
    expect(await asGateway("select * from messaging.gw_report($1, $2, 'delivered', null)", [second, `s${id}`])).toHaveLength(0);
    // The cost recorded is the second partner's, in its currency; the first's stays in message_resends (S-112).
    const [cost] = await asOwner<{ c: string; cur: string }>("select cost_milli_minor::text c, cost_currency cur from messaging.message_routes where message_id = $1", [id]);
    expect(cost).toEqual({ c: "2500", cur: "NGN" });
  });

  it("never replaces a final answer: after the second partner's failure, the first's delivery changes nothing (S-108)", async () => {
    const id = await sent("transactional", 15);
    expect((await due()).map((x) => Number(x.id))).toContain(id);
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "submitted", partner_id: second, partner_ref: `s${id}` }])]);
    await asGateway("select * from messaging.gw_report($1, $2, 'failed', '1')", [second, `s${id}`]);
    expect(await asGateway("select * from messaging.gw_report($1, $2, 'delivered', null)", [first, `f${id}`])).toHaveLength(0);
    expect(await status(id)).toBe("failed");
  });

  it("checks again just before sending, and never moves an answered message to the second partner (S-113)", async () => {
    const id = await sent("transactional", 15);
    expect((await due()).map((x) => Number(x.id))).toContain(id);
    const still = async () => (await asGateway<{ ok: boolean }>("select messaging.gw_resend_still_due($1) ok", [id]))[0].ok;
    expect(await still()).toBe(true);
    // The first partner's report arrives while the batch is running.
    await asGateway("select * from messaging.gw_report($1, $2, 'delivered', null)", [first, `f${id}`]);
    expect(await still()).toBe(false);
    // A re-send recorded anyway changes nothing: the delivery stays with the first partner.
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "submitted", partner_id: second, partner_ref: `s${id}` }])]);
    const [route] = await asOwner<{ partner_id: string }>("select partner_id::text from messaging.message_routes where message_id = $1", [id]);
    expect(route.partner_id).toBe(first);
    expect((await asGateway<{ ok: boolean }>("select messaging.gw_resend_still_due(-1) ok"))[0].ok).toBe(false);
  });

  it("keeps a cost and its currency together (S-112)", async () => {
    const id = await sent("transactional", 15);
    const cost = async () => (await asOwner<{ c: string | null; cur: string | null }>("select cost_milli_minor::text c, cost_currency cur from messaging.message_routes where message_id = $1", [id]))[0];
    // The same partner says its currency but no amount: the stored pair stays as it was.
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "submitted", partner_id: first, cost_currency: "USD" }])]);
    expect(await cost()).toEqual({ c: "2000", cur: "NGN" });
    // A second partner with no price for the route: neither the old amount nor a stray currency is kept.
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "submitted", partner_id: second, partner_ref: `s${id}`, cost_currency: "USD" }])]);
    expect(await cost()).toEqual({ c: null, cur: "USD" });
  });

  it("stops when switched off or at the hourly limit (S-110)", async () => {
    const id = await sent("transactional", 20);
    await asOwner("update messaging.resend_settings set enabled = false");
    expect((await due()).map((x) => Number(x.id))).not.toContain(id);
    await asOwner("update messaging.resend_settings set enabled = true, max_per_hour = (select count(*) from messaging.message_resends where taken_at > now() - interval '1 hour')");
    expect(await asGateway("select * from messaging.gw_resend_due(500)")).toHaveLength(0);
    // At the limit the scheduled check alerts the super admin.
    await M.checkSmsPartners();
    const alerts = await db("select 1 from admin.security_alerts where kind = 'sms' and detail->>'ref' = 'sms-resend-cap'");
    expect(alerts.length).toBeGreaterThan(0);
    await asOwner("update messaging.resend_settings set max_per_hour = 100000");
    expect((await due()).map((x) => Number(x.id))).toContain(id);
  });

  it("counts a re-sent message as a failure for the partner that went quiet, never for the second (S-111)", async () => {
    const p1 = randomUUID(), p2 = randomUUID();
    for (const id of [p1, p2])
      await db("insert into messaging.partners(id, name, kind, host, port, currency, status) values ($1, $2, 'smpp', 'smsc.example.test', 2775, 'NGN', 'active')", [id, `Roll ${id.slice(0, 8)}`]);
    const id = await sent("transactional", 15);
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "submitted", partner_id: p1, partner_ref: `q${id}` }])]);
    await asOwner("update messaging.messages set submitted_at = now() - interval '15 minutes' where id = $1", [id]);
    expect((await asGateway<{ id: string }>("select id::text from messaging.gw_resend_due(500)")).map((x) => Number(x.id))).toContain(id);
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "submitted", partner_id: p2, partner_ref: `r${id}` }])]);
    await asGateway("select * from messaging.gw_report($1, $2, 'delivered', null)", [p2, `r${id}`]);
    await asOwner("update messaging.partner_health set rolled_at = now() - interval '2 hours'");
    let n = -1;
    for (let i = 0; n < 0 && i < 10; i++) {
      n = (await withPlatform({ userId: SYSTEM_USER_ID }, (q) => q.query<{ n: number }>("select messaging.roll_partner_health() n"))).rows[0].n;
      if (n < 0) { await new Promise((f) => setTimeout(f, 200)); await asOwner("update messaging.partner_health set rolled_at = now() - interval '2 hours'"); }
    }
    const rows = await db<{ partner_id: string; sent: number; delivered: number; failed: number }>(
      "select partner_id::text, sent, delivered, failed from messaging.partner_health where partner_id = any($1::uuid[])", [[p1, p2]]);
    expect(rows).toEqual([{ partner_id: p1, sent: 1, delivered: 0, failed: 1 }]);
    await db("update messaging.partners set status = 'paused' where id = any($1::uuid[])", [[p1, p2]]);
  });

  it("lets only the super admin change the switch and limit, audited", async () => {
    const admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" as const };
    const tt = await makeTenant();
    const owner = { userId: await makeUser(tt, "owner"), tenantId: tt, role: "owner" as const };
    const meta = { ip: "203.0.113.10", userAgent: "vitest resend" };
    await expect(M.setResendSettings(owner, meta, { enabled: false, maxPerHour: 10 })).rejects.toThrow(ForbiddenError);
    expect((await M.setResendSettings(admin, meta, { enabled: true, maxPerHour: -1 })).ok).toBe(false);
    expect((await M.setResendSettings(admin, meta, { enabled: true, maxPerHour: 250 })).ok).toBe(true);
    expect(await M.resendSettings(admin)).toEqual({ enabled: true, maxPerHour: 250 });
    const [log] = await db<{ metadata: { now: { maxPerHour: number } } }>(
      "select metadata from platform.audit_log where action = 'sms.resend_settings_changed' and actor_user_id = $1", [admin.userId]);
    expect(log.metadata.now.maxPerHour).toBe(250);
  });

  it("never lets a delivered report undo a failure on a message that wasn't re-sent", async () => {
    const id = await sent("transactional", 1);
    await asGateway("select * from messaging.gw_report($1, $2, 'failed', '1')", [first, `f${id}`]);
    expect(await asGateway("select * from messaging.gw_report($1, $2, 'delivered', null)", [first, `f${id}`])).toHaveLength(0);
    expect(await status(id)).toBe("failed");
  });

  it("is the gateway's only: the app and a business can't take messages or change the re-send record", async () => {
    await expect(db("select * from messaging.gw_resend_due(10)")).rejects.toThrow(/permission denied/);
    await expect(db("insert into messaging.message_resends(message_id, first_partner_id, first_partner_ref) values (1, $1, 'x')", [first])).rejects.toThrow(/permission denied/);
    // A business never sees the table (platform-only RLS; checked for every platform table in rls.test.ts).
  });
});
