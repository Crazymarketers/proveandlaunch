import { describe, it, expect, beforeAll } from "vitest";
import { Client } from "pg";
import { randomBytes, randomUUID } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * Automatic answers to HELP and STOP (migration 0109, IND-024): the gateway asks gw_auto_reply right after storing a
 * reply. An answer goes once per reply, once a day per phone and word, only for a matched reply to a number the
 * partner carries, in a country with "answer STOP and HELP" on, in the business's words or the standard ones. Uses
 * Kenya so other test files' Nigeria settings don't change the outcome.
 */

const meta = { ip: "203.0.113.9", userAgent: "vitest auto replies" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
async function asGateway<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}
const digits = (n: number) => Array.from(randomBytes(n), (b) => String(b % 10)).join("");
type Answer = { partner_id: string; sender: string; msisdn: string; country: string; body: string };

let t: string, owner: Actor, member: Actor, other: Actor, admin: Actor, partner: string, own: string, shared: string;

/** Files a reply as the gateway does, then asks for its answer. */
async function reply(to: string, from: string, keyword: string | null, partnerId = partner, country = "KE"): Promise<{ id: string; answer?: Answer }> {
  const [r] = await asGateway<{ id: string }>("select id::text from messaging.gw_inbound($1, $2, $3, $4, $5)", [partnerId, to, from, keyword, randomBytes(32).toString("hex")]);
  const [answer] = await asGateway<Answer>("select partner_id::text, sender, msisdn, country, body from messaging.gw_auto_reply($1, $2)", [r.id, country]);
  return { id: r.id, answer };
}

beforeAll(async () => {
  t = await makeTenant();
  const o = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, o], JSON.stringify(SMS)]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
  member = { userId: await makeUser(t, "marketing_member"), tenantId: t, role: "marketing_member", products: SMS };
  other = { userId: await makeUser(o, "owner"), tenantId: o, role: "owner", products: SMS };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  partner = randomUUID();
  await db("insert into messaging.partners(id, name, kind, host, port, currency, status) values ($1, $2, 'smpp', 'smsc.example.test', 2775, 'NGN', 'active')", [partner, `Auto ${partner.slice(0, 8)}`]);
  own = "6" + digits(4); shared = "7" + digits(4);
  ok(await M.setCountryReplies(admin, meta, { country: "KE", replies: true, shortcode: true, longNumber: false, stopHelp: true }));
  ok(await M.saveReplyNumber(admin, meta, { number: own, country: "KE", tenantId: t, partnerIds: [partner] }));
  ok(await M.saveReplyNumber(admin, meta, { number: shared, country: "KE", tenantId: null, partnerIds: [partner], note: "Shared" }));
});

describe("answers to HELP and STOP", () => {
  it("are set by the owner or a marketing lead only, fit one text, and are audited without the words", async () => {
    await expect(M.setAutoReplies(member, meta, { helpText: "Acme: call 0800 000 000" })).rejects.toThrow(ForbiddenError);
    expect((await M.setAutoReplies(owner, meta, { helpText: "x".repeat(161) })).ok).toBe(false);
    expect((await M.setAutoReplies(owner, meta, { helpText: "short" })).ok).toBe(false);
    // No links: an answer goes free to anyone who texts HELP (S-365). An email address is fine.
    expect((await M.setAutoReplies(owner, meta, { helpText: "Acme: deals at acme-deals.com today" })).ok).toBe(false);
    expect((await M.setAutoReplies(owner, meta, { helpText: "Acme: see https://x.test/p" })).ok).toBe(false);
    // Emoji make it a 70-character text: this would be two.
    expect((await M.setAutoReplies(owner, meta, { helpText: "Acme 😀 " + "help ".repeat(14) })).ok).toBe(false);
    expect(await M.autoReplies(owner)).toEqual({ helpText: null, stopText: null });
    ok(await M.setAutoReplies(owner, meta, { helpText: "Acme Ltd: help@acme.test or 0800 000 000. Reply STOP to stop.", stopText: "" }));
    expect(await M.autoReplies(owner)).toEqual({ helpText: "Acme Ltd: help@acme.test or 0800 000 000. Reply STOP to stop.", stopText: null });
    expect(await M.autoReplies(other)).toEqual({ helpText: null, stopText: null });
    const [a] = await db<{ metadata: Record<string, unknown> }>("select metadata from platform.audit_log where action = 'sms.auto_replies_set' and target_id = $1", [t]);
    expect(JSON.stringify(a.metadata)).not.toContain("Acme");
    // Another business can't read them, even by asking the table directly.
    const seen = await withTenant({ tenantId: other.tenantId!, userId: other.userId, role: "owner" }, async (q) =>
      (await q.query("select 1 from messaging.auto_replies where tenant_id = $1", [t])).rows);
    expect(seen).toEqual([]);
  });

  it("go once, in the business's words or the standard ones, back on the same partner and number", async () => {
    const phone = "2547" + digits(8);
    const help = await reply(own, phone, "help");
    expect(help.answer).toEqual({ partner_id: partner, sender: own, msisdn: phone, country: "KE", body: "Acme Ltd: help@acme.test or 0800 000 000. Reply STOP to stop." });
    // Asked again for the same reply (a partner's resend finds the same row): nothing more.
    expect(await asGateway("select * from messaging.gw_auto_reply($1, 'KE')", [help.id])).toEqual([]);
    // A second HELP from the same phone the same day: not answered again.
    expect((await reply(own, phone, "help")).answer).toBeUndefined();
    // STOP has its own daily answer; without the business's words, the standard one.
    expect((await reply(own, phone, "stop")).answer?.body).toBe(M.AUTO_REPLY_DEFAULTS.stop);
    // Ordinary text and START: nothing.
    expect((await reply(own, "2547" + digits(8), null)).answer).toBeUndefined();
    expect((await reply(own, "2547" + digits(8), "start")).answer).toBeUndefined();
  });

  it("don't go to a phone abroad or in a blocked country, for a business that may not send, or when the super admin turns them off", async () => {
    // A premium number abroad texting HELP to a Kenyan number (S-362).
    expect((await reply(own, "4470" + digits(8), "help", partner, "GB")).answer).toBeUndefined();
    await db("insert into messaging.country_blocks(country, reason) values ('KE', 'test') on conflict do nothing");
    try { expect((await reply(own, "2547" + digits(8), "help")).answer).toBeUndefined(); }
    finally { await db("delete from messaging.country_blocks where country = 'KE'"); }
    // The business's sending from the site switched off (S-363).
    await db("insert into messaging.business_features(tenant_id, off, updated_by) values ($1, '{web}', $2) on conflict (tenant_id) do update set off = '{web}'", [t, admin.userId]);
    try { expect((await reply(own, "2547" + digits(8), "help")).answer).toBeUndefined(); }
    finally { await db("update messaging.business_features set off = '{}' where tenant_id = $1", [t]); }
    // Off for everyone, or the platform's daily total used up (S-363, S-364); super admin only, audited.
    await expect(M.setAutoReplySettings(owner, meta, { enabled: false, dailyCap: 10 })).rejects.toThrow(ForbiddenError);
    const was = await M.autoReplySettings(admin);
    try {
      ok(await M.setAutoReplySettings(admin, meta, { enabled: false, dailyCap: was.dailyCap }));
      expect((await reply(own, "2547" + digits(8), "help")).answer).toBeUndefined();
      ok(await M.setAutoReplySettings(admin, meta, { enabled: true, dailyCap: 0 }));
      expect((await reply(own, "2547" + digits(8), "help")).answer).toBeUndefined();
    } finally { ok(await M.setAutoReplySettings(admin, meta, { enabled: was.enabled, dailyCap: was.dailyCap })); }
    expect((await reply(own, "2547" + digits(8), "help")).answer).toBeDefined();
    expect((await db("select 1 from platform.audit_log where action = 'sms.auto_reply_settings_set'")).length).toBeGreaterThanOrEqual(3);
  });

  it("don't go for a reply nobody holds, from a partner that doesn't carry the number, or where the country has them off", async () => {
    expect((await reply(shared, "2547" + digits(8), "help")).answer).toBeUndefined();
    const stranger = randomUUID();
    await db("insert into messaging.partners(id, name, kind, host, port, currency, status) values ($1, $2, 'smpp', 'smsc.example.test', 2775, 'NGN', 'active')", [stranger, `Stranger ${stranger.slice(0, 8)}`]);
    expect((await reply(own, "2547" + digits(8), "help", stranger)).answer).toBeUndefined();
    ok(await M.setCountryReplies(admin, meta, { country: "KE", replies: true, shortcode: true, longNumber: false, stopHelp: false }));
    try {
      expect((await reply(own, "2547" + digits(8), "help")).answer).toBeUndefined();
    } finally {
      ok(await M.setCountryReplies(admin, meta, { country: "KE", replies: true, shortcode: true, longNumber: false, stopHelp: true }));
    }
    // The app can't call it: only the gateway.
    await expect(db("select * from messaging.gw_auto_reply(1, 'KE')")).rejects.toThrow(/permission denied/);
  });
});
