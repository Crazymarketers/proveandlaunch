import { describe, it, expect, beforeAll } from "vitest";
import { Client } from "pg";
import { randomBytes, randomUUID } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { encryptSmsText } from "@/products/messaging/messaging/text";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { SYSTEM_USER_ID, withPlatform, withSystem, withTenant } from "@/shared/db/tenant";
import { isOptedOut } from "@/platform/privacy";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * Replies from phones (inbound SMS, MO; step 8, sms/design/partner-connections.md): the gateway stores each one and
 * learns whose it is (a number one business holds, or the business that last texted that phone from a shared number);
 * the text is sealed for that business; STOP puts the phone on the shared opt-out list; the business reads its own.
 */

const meta = { ip: "203.0.113.9", userAgent: "vitest replies" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
async function asGateway<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}
const digits = (n: number) => Array.from(randomBytes(n), (b) => String(b % 10)).join("");
let partner: string, stranger: string;
/** A reply as the gateway files it: by default from the partner that carries the numbers, each one unique. */
const inbound = async (to: string, from: string, keyword: string | null = null, o: { partner?: string; dedupe?: string } = {}) =>
  (await asGateway<{ id: string; tenant_id: string | null; wants_text: boolean }>("select id::text, tenant_id, wants_text from messaging.gw_inbound($1, $2, $3, $4, $5)",
    [o.partner ?? partner, to, from, keyword, o.dedupe ?? randomBytes(32).toString("hex")]))[0];

let t: string, other: string, owner: Actor, rep: Actor, otherOwner: Actor, admin: Actor, key: string;
let own: string, shared: string;
const person = async (tenant: string, role: Actor["role"]): Promise<Actor> => ({ userId: await makeUser(tenant, role), tenantId: tenant, role, products: SMS });

/** A message the business sent from [sender] to [msisdn], through the gateway, so a reply can be matched to it. */
async function sent(sender: string, msisdn: string, apiKey = key): Promise<string> {
  const [{ r }] = await asGateway<{ r: { ids: string[] } }>("select messaging.gw_accept('http', $1, $2::jsonb) r", [apiKey, JSON.stringify([{
    ref: randomBytes(8).toString("hex"), msisdn, country: "NG", network: "mtn", class: "transactional", sender, parts: 1, encoding: "gsm7",
    expires_at: new Date(Date.now() + 3_600_000).toISOString(), text_enc: "v1.aa.bb.cc" }])]);
  return String(r.ids[0]);
}

beforeAll(async () => {
  process.env.SMS_TEXT_KEY = Buffer.alloc(32, 5).toString("base64");
  t = await makeTenant(); other = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, other], JSON.stringify(SMS)]);
  // Every business role sends SMS since 20 Dec 2026; this person stands for someone whose business has SMS switched off.
  owner = await person(t, "owner"); rep = { ...(await person(t, "sales")), products: { ...SMS, sms: false } }; otherOwner = await person(other, "owner");
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  [partner, stranger] = [randomUUID(), randomUUID()];
  for (const id of [partner, stranger])
    await db("insert into messaging.partners(id, name, kind, host, port, currency, status) values ($1, $2, 'smpp', 'smsc.example.test', 2775, 'NGN', 'active')", [id, `Replies ${id.slice(0, 8)}`]);
  own = "5" + digits(4); shared = "4" + digits(4);
  for (const tenant of [t, other]) {
    for (const s of tenant === t ? [own, shared] : [shared]) await db("with b as (insert into messaging.transactional_businesses(tenant_id) values ($1) on conflict do nothing) insert into messaging.sender_ids(tenant_id, sender, country, status, transactional, documents) values ($1, $2, 'NG', 'approved', true, '{company_registration,sender_authorisation}')", [tenant, s]);
    await db("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values ($1, 'NG', '*', '*', 1000000)", [tenant]);
    await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 20, 'test top-up', 'purchase', null)", [tenant]);
  }
  key = (await asOwner<{ id: string }>("insert into messaging.api_keys(tenant_id, label, prefix, secret_hash, mode) values ($1, 'k', $2, $3, 'live') returning id",
    [t, randomBytes(5).toString("hex"), randomBytes(32).toString("hex")]))[0].id;
  // Nigeria carries replies to short codes (the numbers here are 5 digits).
  ok(await M.setCountryReplies(admin, meta, { country: "NG", replies: true, shortcode: true, longNumber: false, stopHelp: false }));
  ok(await M.saveReplyNumber(admin, meta, { number: own, country: "NG", tenantId: t, partnerIds: [partner] }));
  ok(await M.saveReplyNumber(admin, meta, { number: shared, country: "NG", tenantId: null, partnerIds: [partner], note: "Shared short code" }));
});

describe("reply numbers", () => {
  it("are set by the super admin only, audited, and a business sees only its own", async () => {
    await expect(M.saveReplyNumber(owner, meta, { number: "12345", country: "NG", tenantId: t, partnerIds: [partner] })).rejects.toThrow(ForbiddenError);
    expect((await M.saveReplyNumber(admin, meta, { number: "12a", country: "NG", tenantId: null, partnerIds: [partner] })).ok).toBe(false);
    expect((await M.saveReplyNumber(admin, meta, { number: "12345", country: "NG", tenantId: null, partnerIds: [] })).ok).toBe(false);
    expect((await M.saveReplyNumber(admin, meta, { number: "12345", country: "NG", tenantId: null, partnerIds: [randomUUID()] })).ok).toBe(false);
    expect((await M.saveReplyNumber(admin, meta, { number: "12345", country: "NG", tenantId: randomUUID(), partnerIds: [partner] })).ok).toBe(false);
    expect((await db("select 1 from platform.audit_log where action = 'sms.reply_number_saved' and target_id = $1", [own])).length).toBe(1);
    const seen = await withTenant({ tenantId: other, userId: otherOwner.userId, role: "owner" }, async (q) =>
      (await q.query<{ number: string }>("select number from messaging.reply_numbers where number = any($1)", [[own, shared]])).rows);
    expect(seen).toEqual([]);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) =>
      q.query("insert into messaging.reply_numbers(number, country, tenant_id) values ('99887', 'NG', $1)", [t]))).rejects.toThrow();
  });
});

describe("held numbers (S-089)", () => {
  it("can't be sent from by another business, and move only when confirmed, staying nobody's for 72 hours", async () => {
    const held = "6" + digits(4);
    ok(await M.saveReplyNumber(admin, meta, { number: held, country: "NG", tenantId: t, partnerIds: [partner] }));
    await db("with b as (insert into messaging.transactional_businesses(tenant_id) values ($1) on conflict do nothing) insert into messaging.sender_ids(tenant_id, sender, country, status, transactional, documents) values ($1, $2, 'NG', 'approved', true, '{company_registration,sender_authorisation}')", [other, held]);
    const [{ ok: allowed }] = await asOwner<{ ok: boolean }>("select messaging.sender_ok($1, 'NG', $2) ok", [other, held]);
    expect(allowed).toBe(false);
    expect((await M.saveReplyNumber(admin, meta, { number: held, country: "NG", tenantId: other, partnerIds: [partner] })).ok).toBe(false);
    ok(await M.saveReplyNumber(admin, meta, { number: held, country: "NG", tenantId: other, partnerIds: [partner], confirmMove: true }));
    expect((await inbound(held, "23480" + digits(8))).tenant_id).toBeNull();
    expect((await db("select 1 from platform.audit_log where action = 'sms.reply_number_moved' and target_id = $1", [held])).length).toBe(1);
  });
});

describe("storing a reply", () => {
  it("matches a number one business holds, and links the message it answers", async () => {
    const phone = "23480" + digits(8);
    const msg = await sent(own, phone);
    const r = await inbound(own, phone);
    expect(r.tenant_id).toBe(t);
    const [row] = await db<{ matched_by: string; reply_to: string }>("select matched_by, reply_to::text from messaging.inbound_messages where id = $1", [r.id]);
    expect(row).toEqual({ matched_by: "number", reply_to: msg });
  });

  it("matches a shared number only when one business alone texted that phone from it (S-088)", async () => {
    const phone = "23480" + digits(8);
    await sent(shared, phone);
    const otherKey = (await asOwner<{ id: string }>("insert into messaging.api_keys(tenant_id, label, prefix, secret_hash, mode) values ($1, 'k', $2, $3, 'live') returning id",
      [other, randomBytes(5).toString("hex"), randomBytes(32).toString("hex")]))[0].id;
    await sent(shared, phone, otherKey);
    const r = await inbound(shared, phone, "stop");
    expect(r.tenant_id).toBeNull();
    const [row] = await db<{ matched_by: string; opt_out_tenant: string; reply_to: string | null }>("select matched_by, opt_out_tenant, reply_to from messaging.inbound_messages where id = $1", [r.id]);
    // Nobody reads it, but the STOP still counts, recorded as the newest sender.
    expect(row).toEqual({ matched_by: "ambiguous", opt_out_tenant: other, reply_to: null });
    expect((await asGateway<{ ok: boolean }>("select messaging.gw_inbound_text($1, 'v1.a.b.c') ok", [r.id]))[0].ok).toBe(false);
  });

  it("counts a reply from a partner that doesn't carry the number as nobody's, and its STOP as nothing (S-087)", async () => {
    const phone = "23480" + digits(8);
    await sent(own, phone);
    const r = await inbound(own, phone, "stop", { partner: stranger });
    expect(r.tenant_id).toBeNull();
    expect((await db<{ matched_by: string; opt_out_tenant: string | null }>("select matched_by, opt_out_tenant from messaging.inbound_messages where id = $1", [r.id]))[0])
      .toEqual({ matched_by: "wrong_partner", opt_out_tenant: null });
    await expect(inbound(own, phone, null, { partner: randomUUID() })).rejects.toThrow(/unknown partner/);
  });

  it("treats a resend as the same reply and reads a national number in the number's country (S-091)", async () => {
    const dedupe = randomBytes(32).toString("hex");
    const a = await inbound(own, "08031234567", null, { dedupe });
    const b = await inbound(own, "08031234567", null, { dedupe });
    expect(b.id).toBe(a.id);
    expect(b.wants_text).toBe(false);
    expect((await db<{ msisdn: string }>("select msisdn::text from messaging.inbound_messages where id = $1", [a.id]))[0].msisdn).toBe("2348031234567");
    await expect(inbound("7" + digits(4), "08031234567")).rejects.toThrow(/bad address/);
  });

  it("matches a shared number to the business that last texted that phone from it, within 72 hours", async () => {
    const phone = "23480" + digits(8);
    await sent(shared, phone);
    expect((await inbound(shared, phone)).tenant_id).toBe(t);
    // Older than 72 hours: nobody.
    const old = "23480" + digits(8);
    const id = await sent(shared, old);
    await asOwner("update messaging.messages set accepted_at = now() - interval '4 days' where id = $1", [id]);
    const r = await inbound(shared, old);
    expect(r.tenant_id).toBeNull();
    // But a STOP four days later still reaches the opt-out list of the business that texted them (S-145).
    const stop = await inbound(shared, old, "stop");
    expect(stop.tenant_id).toBeNull();
    expect((await db<{ opt_out_tenant: string | null }>("select opt_out_tenant from messaging.inbound_messages where id = $1", [stop.id]))[0].opt_out_tenant).toBe(t);
  });

  it("files a STOP to a number moved in the last 72 hours against its holder (S-145)", async () => {
    const num = "6" + digits(4);
    ok(await M.saveReplyNumber(admin, meta, { number: num, country: "NG", tenantId: other, partnerIds: [partner] }));
    ok(await M.saveReplyNumber(admin, meta, { number: num, country: "NG", tenantId: t, partnerIds: [partner], confirmMove: true }));
    const r = await inbound(num, "23480" + digits(8), "stop");
    expect(r.tenant_id).toBeNull();
    expect((await db<{ opt_out_tenant: string | null }>("select opt_out_tenant from messaging.inbound_messages where id = $1", [r.id]))[0].opt_out_tenant).toBe(t);
  });

  it("keeps a reply to an unknown number without its text, for the super admin only", async () => {
    const r = await inbound("7" + digits(4), "23480" + digits(8));
    expect(r.tenant_id).toBeNull();
    expect((await asGateway<{ ok: boolean }>("select messaging.gw_inbound_text($1, 'v1.a.b.c') ok", [r.id]))[0].ok).toBe(false);
    expect((await db<{ matched_by: string }>("select matched_by from messaging.inbound_messages where id = $1", [r.id]))[0].matched_by).toBe("none");
  });

  it("takes the sealed text once, and refuses bad addresses and words", async () => {
    const r = await inbound(own, "23480" + digits(8));
    expect((await asGateway<{ ok: boolean }>("select messaging.gw_inbound_text($1, $2) ok", [r.id, encryptSmsText(t, `inbound:${r.id}`, "Yes please")]))[0].ok).toBe(true);
    expect((await asGateway<{ ok: boolean }>("select messaging.gw_inbound_text($1, 'v1.x.y.z') ok", [r.id]))[0].ok).toBe(false);
    await expect(inbound("12ab", "2348012345678")).rejects.toThrow(/bad address/);
    await expect(inbound(own, "12")).rejects.toThrow(/bad address/);
    await expect(inbound(own, "2348012345678", null, { dedupe: "nope" })).rejects.toThrow(/bad dedupe/);
    await expect(inbound(own, "2348012345678", "delete")).rejects.toThrow(/bad keyword/);
  });

  it("is written only through the gateway's functions", async () => {
    await expect(db("insert into messaging.inbound_messages(to_number, msisdn, matched_by) values ('12345', 2348012345678, 'none')")).rejects.toThrow(/permission/);
    await expect(asGateway("select * from messaging.inbound_messages")).rejects.toThrow(/permission/);
    await expect(asGateway("select * from messaging.reply_opt_outs_due()")).rejects.toThrow(/permission/);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) =>
      q.query("select messaging.gw_inbound(null, '12345', '2348012345678', null, null)"))).rejects.toThrow(/permission/);
  });
});

describe("reading replies", () => {
  it("shows a business its own replies with the text opened, and nobody else's", async () => {
    const phone = "23480" + digits(8);
    const msg = await sent(own, phone);
    const r = await inbound(own, phone);
    await asGateway("select messaging.gw_inbound_text($1, $2)", [r.id, encryptSmsText(t, `inbound:${r.id}`, "What time do you open?")]);
    const mine = await M.listReplies(owner);
    const reply = mine.find((x) => x.id === r.id);
    const [{ ref }] = await db<{ ref: string }>("select ref from messaging.messages where id = $1", [msg]);
    expect(reply).toMatchObject({ from: phone, to: own, text: "What time do you open?", keyword: null, replyTo: ref });
    expect((await M.listReplies(otherOwner)).find((x) => x.id === r.id)).toBeUndefined();
    await expect(M.listReplies(rep)).rejects.toThrow(ForbiddenError);
    // Paging back.
    expect((await M.listReplies(owner, { before: r.id })).every((x) => BigInt(x.id) < BigInt(r.id))).toBe(true);
  });

  it("shows a text that won't open as unreadable rather than failing", async () => {
    const r = await inbound(own, "23480" + digits(8));
    await asGateway("select messaging.gw_inbound_text($1, $2)", [r.id, encryptSmsText(other, `inbound:${r.id}`, "sealed for someone else")]);
    expect((await M.listReplies(owner)).find((x) => x.id === r.id)?.text).toBeNull();
  });

  it("drops the text after 90 days and keeps who replied", async () => {
    const r = await inbound(own, "23480" + digits(8));
    await asGateway("select messaging.gw_inbound_text($1, 'v1.a.b.c')", [r.id]);
    await asOwner("update messaging.inbound_messages set received_at = now() - interval '91 days' where id = $1", [r.id]);
    await asOwner("select messaging.purge_old_texts()");
    const [row] = await db<{ text_enc: string | null; msisdn: string }>("select text_enc, msisdn::text from messaging.inbound_messages where id = $1", [r.id]);
    expect(row.text_enc).toBeNull();
    expect(row.msisdn).toMatch(/^234/);
    // A reply that was nobody's goes after 30 days; a matched one stays until 2 years.
    const gone = await inbound("7" + digits(4), "23480" + digits(8));
    await asOwner("update messaging.inbound_messages set received_at = now() - interval '31 days' where id = any($1)", [[gone.id, r.id]]);
    await asOwner("select messaging.purge_old_texts()");
    expect((await db("select id from messaging.inbound_messages where id = any($1)", [[gone.id, r.id]])).length).toBe(1);
  });
});

describe("STOP replies", () => {
  it("put the phone on the shared opt-out list once, recorded as the business", async () => {
    const phone = "23480" + digits(8);
    await sent(own, phone);
    const r = await inbound(own, phone, "stop");
    const first = await M.processSmsReplies();
    expect(first.optedOut).toBeGreaterThanOrEqual(1);
    expect(await withSystem(t, (q) => isOptedOut(q, { phone: `+${phone}` }))).toBe(true);
    expect((await db<{ opt_out_done: boolean }>("select opt_out_done from messaging.inbound_messages where id = $1", [r.id]))[0].opt_out_done).toBe(true);
    const again = await M.processSmsReplies();
    expect(await db("select 1 from messaging.reply_opt_outs_due() where id = $1", [r.id])).toEqual([]);
    expect(again.optedOut).toBe(0);
  });

  it("are worked through by the scheduled job only", async () => {
    await expect(withPlatform({ userId: admin.userId }, (q) => q.query("select * from messaging.reply_opt_outs_due()"))).rejects.toThrow(/scheduled/);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("select messaging.reply_opt_outs_done('{1}')"))).rejects.toThrow(/scheduled/);
    // The system user in one business marks only that business's replies.
    const phone = "23480" + digits(8);
    const r = await inbound(own, phone, "stop");
    expect((await withSystem(other, async (q) => (await q.query<{ n: number }>("select messaging.reply_opt_outs_done($1::bigint[]) n", [[r.id]])).rows[0].n))).toBe(0);
    expect((await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => (await q.query<{ id: string }>("select id::text from messaging.reply_opt_outs_due()")).rows)).map((x) => x.id)).toContain(r.id);
    await M.processSmsReplies();
  });
});
