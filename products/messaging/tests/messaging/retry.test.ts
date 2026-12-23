import { describe, it, expect, beforeAll } from "vitest";
import { Client } from "pg";
import { randomBytes, randomUUID } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { encryptSmsText } from "@/products/messaging/messaging/text";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";
import { recordOptOut } from "@/platform/privacy";

/*
 * Retrying failed messages (step 10b, sms/design/lessons-from-current-platform.md). Failed messages become draft
 * campaigns grouped by sender, class and text, so the business sees the count and cost before anything is sent.
 * Codes where a retry can't help, messages that didn't fail, texts past 90 days and opted-out people are left out.
 */

const meta = { ip: "203.0.113.11", userAgent: "vitest retry" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
async function asGateway<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}

let t: string, other: string, owner: Actor, member: Actor, rep: Actor, otherOwner: Actor, key: string, partner: string;
const person = async (tenant: string, role: Actor["role"]): Promise<Actor> => ({ userId: await makeUser(tenant, role), tenantId: tenant, role, products: SMS });

/** Sends one message through the gateway, then gives it the final status and code a partner would. Returns its ref. */
async function message(msisdn: string, text: string, status: string, code: string | null, o: { sender?: string; cls?: string } = {}): Promise<string> {
  const ref = randomBytes(8).toString("hex");
  const [{ r }] = await asGateway<{ r: { ids: string[] } }>("select messaging.gw_accept('http', $1, $2::jsonb) r", [key, JSON.stringify([{
    ref, msisdn, country: "NG", network: "mtn", class: o.cls ?? "marketing", sender: o.sender ?? "ShopNG", parts: 1, encoding: "gsm7",
    expires_at: new Date(Date.now() + 3_600_000).toISOString(), text_enc: encryptSmsText(t, ref, text) }])]);
  const id = Number(r.ids[0]);
  await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status: "submitted", partner_id: partner, partner_ref: `r${id}` }])]);
  await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id, status, error_code: code }])]);
  return ref;
}
const credits = async () => Number((await db<{ n: string }>("select coalesce(sum(delta), 0)::text n from billing.credit_ledger where tenant_id = $1", [t]))[0].n);

beforeAll(async () => {
  process.env.SMS_TEXT_KEY = Buffer.alloc(32, 7).toString("base64");
  t = await makeTenant(); other = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, other], JSON.stringify(SMS)]);
  // Every business role sends SMS since 20 Dec 2026; this person stands for someone whose business has SMS switched off.
  owner = await person(t, "owner"); member = await person(t, "marketing_member"); rep = { ...(await person(t, "sales")), products: { ...SMS, sms: false } }; otherOwner = await person(other, "owner");
  // Staff send within the owner's allowance (migration 0091); this member has no limit.
  await asOwner("insert into messaging.sms_allowances(tenant_id, user_id, kind, set_by) values ($1, $2, 'unlimited', $3)", [t, member.userId, owner.userId]);
  partner = randomUUID();
  await db("insert into messaging.partners(id, name, kind, host, port, currency, status) values ($1, $2, 'smpp', 'smsc.example.test', 2775, 'NGN', 'active')", [partner, `Retry ${partner.slice(0, 8)}`]);
  for (const s of ["ShopNG", "ShopAlerts"]) await db("with b as (insert into messaging.transactional_businesses(tenant_id) values ($1) on conflict do nothing) insert into messaging.sender_ids(tenant_id, sender, country, status, transactional, documents) values ($1, $2, 'NG', 'approved', true, '{company_registration,sender_authorisation}')", [t, s]);
  await db("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values ($1, 'NG', '*', '*', 1000000)", [t]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 50, 'test top-up', 'purchase', null)", [t]);
  key = (await asOwner<{ id: string }>("insert into messaging.api_keys(tenant_id, label, prefix, secret_hash, mode) values ($1, 'k', $2, $3, 'live') returning id",
    [t, randomBytes(5).toString("hex"), randomBytes(32).toString("hex")]))[0].id;
});

describe("retrying failed messages", () => {
  it("groups failed messages into drafts by sender, class and text, and leaves out what a retry can't fix", async () => {
    const a1 = await message("2348031230001", "Sale today", "failed", "8");
    const a2 = await message("2348031230002", "Sale today", "expired", null);
    const a3 = await message("2348031230003", "Sale today", "unknown", null);
    // "unknown" can still turn into delivered, so it is retried only after a day.
    await asOwner("update messaging.messages set done_at = now() - interval '25 hours' where ref = $1", [a3]);
    const b1 = await message("2348031230004", "Your order shipped", "failed", "dlr:34", { sender: "ShopAlerts", cls: "transactional" });
    const barred = await message("2348031230005", "Sale today", "failed", "11");
    const absent = await message("2348031230006", "Sale today", "failed", "dlr:1");
    const fine = await message("2348031230007", "Sale today", "delivered", null);
    const gone = await message("2348031230008", "Sale today", "failed", "8");
    await asOwner("delete from messaging.message_texts t using messaging.messages m where t.message_id = m.id and m.ref = $1", [gone]);
    const stopped = await message("2348031230009", "Sale today", "failed", "8");
    await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => recordOptOut(q, { phone: "08031230009", note: "asked by text" }));
    const before = await credits();

    const r = ok(await M.retryFailedMessages(owner, meta, {
      ids: [a1, a2, a3, b1, barred, absent, fine, gone, stopped, randomBytes(8).toString("hex"), a1], consent: true }));
    expect(r.skipped).toEqual({ notFound: 1, notFailed: 1, alreadyRetried: 0, needsManage: 0, wontHelp: 2, textGone: 1, tooManyGroups: 0, sensitive: 0 });
    expect(r.drafts).toHaveLength(2);
    const sale = r.drafts.find((d) => d.numbers === 3)!;
    expect(sale).toMatchObject({ numbers: 3, optedOut: 1 });
    expect(r.drafts.find((d) => d !== sale)).toMatchObject({ numbers: 1, optedOut: 0 });

    const camps = await db<{ id: string; status: string; sender: string; class: string }>(
      "select id, status, sender, class from messaging.campaigns where id = any($1) order by sender", [r.drafts.map((d) => d.campaignId)]);
    expect(camps.map((c) => [c.status, c.sender, c.class])).toEqual([["draft", "ShopAlerts", "transactional"], ["draft", "ShopNG", "marketing"]]);
    // The usual breakdown works on a retry draft, and nothing is charged until Send.
    const bd = ok(await M.campaignBreakdown(owner, { campaignId: sale.campaignId }));
    expect(bd).toBeTruthy();
    expect(await credits()).toBe(before);
    const evidence = await db<{ metadata: { messages: string[] } }>("select metadata from platform.audit_log where action = 'sms.retry_prepared' and tenant_id = $1 and target_id = $2", [t, sale.campaignId]);
    expect(evidence[0].metadata.messages.sort()).toEqual([a1, a2, a3, stopped].sort());

    // Each message is retried once: a second try finds nothing left to retry.
    const again = await M.retryFailedMessages(owner, meta, { ids: [a1, a2, b1], consent: true });
    expect(again.ok).toBe(false);
    expect((await db("select count(*)::int n from messaging.message_retries where campaign_id = any($1)", [r.drafts.map((d) => d.campaignId)]))[0]).toEqual({ n: 5 });
  });

  it("seals a retry draft: no other numbers, no removed numbers, no new text (S-115)", async () => {
    const f = await message("2348031230020", "Sealed text", "failed", "8");
    const { drafts: [d] } = ok(await M.retryFailedMessages(owner, meta, { ids: [f], consent: true }));
    expect((await M.addCampaignNumbers(owner, meta, { campaignId: d.campaignId, numbers: ["08031239999"], consent: true })).ok).toBe(false);
    const asBiz = <T>(fn: (q: import("@/shared/db/client").Queryable) => Promise<T>) => withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, fn);
    await expect(asBiz((q) => q.query("insert into messaging.campaign_recipients(campaign_id, seq, tenant_id, msisdn) values ($1, 99, $2, 2348031239999)", [d.campaignId, t]))).rejects.toThrow(/sealed/);
    await expect(asBiz((q) => q.query("delete from messaging.campaign_recipients where campaign_id = $1", [d.campaignId]))).rejects.toThrow(/sealed/);
    await expect(asBiz((q) => q.query("update messaging.campaigns set sender = 'ShopAlerts' where id = $1", [d.campaignId]))).rejects.toThrow(/retry draft/);
    await expect(asBiz((q) => q.query("update messaging.campaigns set sealed = false where id = $1", [d.campaignId]))).rejects.toThrow(/retry draft/);
    // The speed and name of a retry draft can still be set before Send.
    await asBiz((q) => q.query("update messaging.campaigns set per_minute = 100, name = 'Retry' where id = $1", [d.campaignId]));
  });

  it("needs sms.manage for messages that came in through the API or SMPP, and waits a day on unknown ones", async () => {
    const f = await message("2348031230021", "Api text", "failed", "8");
    const r = await M.retryFailedMessages(member, meta, { ids: [f], consent: true });
    expect(r.ok).toBe(false);
    const u = await message("2348031230022", "Unknown text", "unknown", null);
    expect((await M.retryFailedMessages(owner, meta, { ids: [u], consent: true })).ok).toBe(false);
    await asOwner("update messaging.messages set done_at = now() - interval '25 hours' where ref = $1", [u]);
    expect(ok(await M.retryFailedMessages(owner, meta, { ids: [u], consent: true })).drafts).toHaveLength(1);
  });

  it("needs the consent box and at least one message that can be retried", async () => {
    const f = await message("2348031230010", "Again", "failed", "8");
    expect((await M.retryFailedMessages(owner, meta, { ids: [f] })).ok).toBe(false);
    expect((await M.retryFailedMessages(owner, meta, { ids: ["not-a-ref"], consent: true })).ok).toBe(false);
    const fine = await message("2348031230011", "Again", "delivered", null);
    expect((await M.retryFailedMessages(owner, meta, { ids: [fine], consent: true })).ok).toBe(false);
  });

  it("checks the permission on the server and never reaches another business's messages", async () => {
    const f = await message("2348031230012", "Private", "failed", "8");
    await expect(M.retryFailedMessages(rep, meta, { ids: [f], consent: true })).rejects.toThrow(ForbiddenError);
    const r = await M.retryFailedMessages(otherOwner, meta, { ids: [f], consent: true });
    expect(r.ok).toBe(false);
    expect((await db("select 1 from messaging.campaigns where tenant_id = $1", [other])).length).toBe(0);
  });
});
