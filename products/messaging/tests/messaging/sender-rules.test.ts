import { describe, it, expect, beforeAll } from "vitest";
import { Client } from "pg";
import { randomBytes, randomUUID } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";
import { smsSignin } from "../../../../tests/helpers/sms-signins";

/*
 * Who may send what, from which sender name, on which route (owner, 13 Dec 2026, and the decision on finding S-067):
 * - transactional messages only for a business the super admin turned them on for,
 * - and only from a sender name approved for them after its documents were checked (kept 22 Dec 2026, S-417);
 * - a route may list the sender names it carries, and then refuses any other.
 * Botswana (BW) is used so no other test's prices or routes get in the way.
 */

const meta = { ip: "203.0.113.15", userAgent: "vitest sender rules" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const DOCS = ["company_registration", "sender_authorisation"];
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);

/** Runs SQL as the gateway's own database role. */
async function asGateway<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}

let t: string, owner: Actor, admin: Actor, login: string, sender: string, plain: string;
const item = (over: Record<string, unknown> = {}) => ({ ref: randomBytes(8).toString("hex"), msisdn: "26771234567", country: "BW", network: "mascom",
  class: "transactional", sender: "BankBW", parts: 1, encoding: "gsm7", expires_at: new Date(Date.now() + 86_400_000).toISOString(), text_enc: "v1.aa.bb.cc", ...over });
const accept = async (over: Record<string, unknown> = {}) =>
  (await asGateway<{ r: { ok: boolean; code?: string } }>("select messaging.gw_accept('smpp', $1, $2::jsonb) r", [login, JSON.stringify([item(over)])]))[0].r;

beforeAll(async () => {
  t = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  login = await smsSignin(t, { userId: owner.userId });
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 50, 'test top-up', 'purchase', null)", [t]);
  await db("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values ($1, 'BW', '*', '*', 1000000)", [t]);
  // Botswana isn't open to every business (migration 0114), so the super admin opens it for this one.
  await db("insert into messaging.business_countries(tenant_id, country, reason) values ($1, 'BW', 'test business sends to Botswana')", [t]);
  sender = ok(await M.requestSenderId(owner, meta, { sender: "BankBW", country: "BW", wantsTransactional: true })).id;
  plain = ok(await M.requestSenderId(owner, meta, { sender: "ShopBW", country: "BW" })).id;
});

describe("transactional sending", () => {
  it("needs documents before a sender name may send it", async () => {
    await expect(M.decideSenderId(owner, meta, { senderId: sender, approve: true })).rejects.toThrow(ForbiddenError);
    expect((await M.decideSenderId(admin, meta, { senderId: sender, approve: true, transactional: true, documents: ["company_registration"] })).ok).toBe(false);
    ok(await M.decideSenderId(admin, meta, { senderId: sender, approve: true, transactional: true, documents: DOCS }));
    ok(await M.decideSenderId(admin, meta, { senderId: plain, approve: true }));
    const [a] = await db<{ metadata: { transactional: boolean; documents: string[] } }>(
      "select metadata from platform.audit_log where action = 'sms.sender_approved' and target_id = $1", [sender]);
    expect(a.metadata).toMatchObject({ transactional: true, documents: DOCS });
    // The database holds the same rule, and a business can't ask for a sender that is already transactional.
    await expect(asOwner("update messaging.sender_ids set documents = '{}' where id = $1", [sender])).rejects.toThrow();
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query(
      "insert into messaging.sender_ids(tenant_id, sender, country, transactional, documents) values ($1, 'Sneaky', 'BW', true, $2)", [t, DOCS]))).rejects.toThrow(/row-level security/);
  });

  it("is off for a business until the super admin turns it on, and the switch is audited", async () => {
    expect(await accept()).toMatchObject({ ok: false, code: "business_not_transactional" });
    expect(await accept({ class: "marketing" })).toMatchObject({ ok: true });
    const draft = await M.createCampaign(owner, meta, { name: "Alerts", sender: "BankBW", class: "transactional", text: "Your card was used" });
    expect(draft.ok === false && draft.field).toBe("class");
    await expect(M.setBusinessTransactional(owner, meta, { tenantId: t, enabled: true, note: "me" })).rejects.toThrow(ForbiddenError);
    expect((await M.setBusinessTransactional(admin, meta, { tenantId: t, enabled: true, note: "" })).ok).toBe(false);
    ok(await M.setBusinessTransactional(admin, meta, { tenantId: t, enabled: true, note: "Bank licence and sample alerts checked" }));
    expect((await M.setBusinessTransactional(admin, meta, { tenantId: t, enabled: true, note: "again" })).ok).toBe(false);
    expect((await db("select 1 from platform.audit_log where action = 'sms.transactional_enabled' and target_id = $1", [t])).length).toBe(1);
    expect(await accept()).toMatchObject({ ok: true });
  });

  it("is refused from a sender name approved for marketing only, or never registered (kept by the owner, 22 Dec 2026)", async () => {
    expect(await accept({ sender: "ShopBW" })).toMatchObject({ ok: false, code: "sender_not_transactional" });
    expect(await accept({ sender: "NeverAsked" })).toMatchObject({ ok: false, code: "sender_not_transactional" });
    expect(await accept({ sender: "NeverAsked", class: "marketing" })).toMatchObject({ ok: true });
    const draft = await M.createCampaign(owner, meta, { name: "Shop alerts", sender: "ShopBW", class: "transactional", text: "Your order shipped" });
    expect(draft.ok === false && draft.field).toBe("sender");
    // The super admin allows it once documents arrive, and can stop it again with a reason.
    expect((await M.setSenderTransactional(admin, meta, { senderId: plain, transactional: true })).ok).toBe(false);
    ok(await M.setSenderTransactional(admin, meta, { senderId: plain, transactional: true, documents: DOCS }));
    expect(await accept({ sender: "ShopBW" })).toMatchObject({ ok: true });
    expect((await M.setSenderTransactional(admin, meta, { senderId: plain, transactional: false })).ok).toBe(false);
    ok(await M.setSenderTransactional(admin, meta, { senderId: plain, transactional: false, note: "Authorisation letter expired" }));
    expect(await accept({ sender: "ShopBW" })).toMatchObject({ ok: false, code: "sender_not_transactional" });
    await expect(M.setSenderTransactional(owner, meta, { senderId: plain, transactional: true, documents: DOCS })).rejects.toThrow(ForbiddenError);
  });
});

describe("sender names per route", () => {
  it("carry only the listed names when the super admin lists them", async () => {
    const partner = randomUUID();
    await db(`insert into messaging.partners(id, name, kind, host, port, tls, system_id, currency, status)
              values ($1, $2, 'smpp', 'smsc.example.test', 2775, true, 'plgw', 'USD', 'active')`, [partner, `Route ${partner.slice(0, 8)}`]);
    expect((await M.saveRoute(admin, meta, { country: "BW", network: "mascom", class: "*", partnerIds: [partner], senderMode: "listed" })).ok).toBe(false);
    ok(await M.saveRoute(admin, meta, { country: "BW", network: "mascom", class: "*", partnerIds: [partner], senderMode: "listed", senders: ["BANKBW"] }));
    expect(await accept()).toMatchObject({ ok: true });
    expect(await accept({ class: "marketing", sender: "ShopBW" })).toMatchObject({ ok: false, code: "sender_not_on_route" });
    // Another network's route has no list.
    expect(await accept({ class: "marketing", sender: "ShopBW", network: "orange", msisdn: "26772234567" })).toMatchObject({ ok: true });
    const [a] = await db<{ metadata: { senderMode: string; senders: string[] } }>(
      "select metadata from platform.audit_log where action = 'sms.route_saved' and actor_user_id = $1 order by id desc limit 1", [admin.userId]);
    expect(a.metadata).toMatchObject({ senderMode: "listed", senders: ["bankbw"] });
    // Saving the partners again without a mode keeps the list (S-137).
    ok(await M.saveRoute(admin, meta, { country: "BW", network: "mascom", class: "*", partnerIds: [partner] }));
    expect(await accept({ class: "marketing", sender: "ShopBW" })).toMatchObject({ ok: false, code: "sender_not_on_route" });
    // Back to any approved name: the list is cleared.
    ok(await M.saveRoute(admin, meta, { country: "BW", network: "mascom", class: "*", partnerIds: [partner], senderMode: "any" }));
    expect(await accept({ class: "marketing", sender: "ShopBW" })).toMatchObject({ ok: true });
    expect((await db("select 1 from messaging.route_senders s join messaging.routes r on r.id = s.route_id where r.country = 'BW'")).length).toBe(0);
  });
});

describe("turning transactional off", () => {
  it("holds what is waiting to go, and stops the re-send (S-136)", async () => {
    const r = await asGateway<{ r: { ok: boolean; ids: number[] } }>("select messaging.gw_accept('smpp', $1, $2::jsonb) r",
      [login, JSON.stringify([item({ release_at: new Date(Date.now() + 3_600_000).toISOString() }), item({ class: "marketing" })])]);
    expect(r[0].r.ok).toBe(true);
    const [txn, mkt] = r[0].r.ids;
    await asOwner("update messaging.messages set status = 'submitted' where id = $1", [mkt]);
    ok(await M.setBusinessTransactional(admin, meta, { tenantId: t, enabled: false, note: "Paused after complaints" }));
    const st = await db<{ id: string; status: string }>("select id::text, status from messaging.messages where id = any($1::bigint[])", [[txn, mkt]]);
    expect(st.find((m) => m.id === String(txn))?.status).toBe("held");
    expect(st.find((m) => m.id === String(mkt))?.status).toBe("submitted");
    const [a] = await db<{ metadata: { held: number } }>("select metadata from platform.audit_log where action = 'sms.transactional_disabled' and target_id = $1", [t]);
    expect(a.metadata.held).toBeGreaterThanOrEqual(1);   // earlier tests left queued transactional messages too
    // A transactional message already with a partner is not re-sent through another.
    await asOwner("update messaging.messages set status = 'submitted' where id = $1", [txn]);
    expect((await asGateway<{ d: boolean }>("select messaging.gw_resend_still_due($1) d", [txn]))[0].d).toBe(false);
    await expect(asGateway("select messaging.hold_transactional($1, null)", [t])).rejects.toThrow();
  });
});
