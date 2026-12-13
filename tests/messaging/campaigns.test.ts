import { describe, it, expect, beforeAll } from "vitest";
import { Client } from "pg";
import { randomBytes } from "node:crypto";
import * as M from "@/modules/messaging";
import { decryptSmsText, encryptSmsText, normaliseMsisdn, numberPlace, smsParts } from "@/modules/messaging/text";
import { ForbiddenError } from "@/modules/identity/errors";
import type { Actor } from "@/modules/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../helpers/fixtures";

/*
 * Campaigns (step 7, sms/design/queuing.md): the text rules the app shares with the gateway (parts, numbers,
 * networks, encryption), drafts and numbers, the per-network breakdown before Send, the state changes, and the
 * gateway's feeder functions that release a campaign through the same gw_accept as every other door.
 */

const meta = { ip: "203.0.113.7", userAgent: "vitest campaigns" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const no = <T>(r: M.Result<T>) => { if (r.ok) throw new Error("expected a refusal"); return r; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
async function asGateway<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}

let t: string, other: string, owner: Actor, member: Actor, rep: Actor, otherOwner: Actor;
const person = async (tenant: string, role: Actor["role"]): Promise<Actor> => ({ userId: await makeUser(tenant, role), tenantId: tenant, role, products: SMS });

beforeAll(async () => {
  process.env.SMS_TEXT_KEY = Buffer.alloc(32, 3).toString("base64");
  t = await makeTenant(); other = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, other], JSON.stringify(SMS)]);
  owner = await person(t, "owner"); member = await person(t, "marketing_member"); rep = await person(t, "sales");
  otherOwner = await person(other, "owner");
  const admin: Actor = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  const { id } = ok(await M.requestSenderId(owner, meta, { sender: "ShopNG" }));
  ok(await M.decideSenderId(admin, meta, { senderId: id, approve: true }));
  for (const [net, cls, ucr] of [["*", "*", 2_000_000], ["mtn", "marketing", 3_000_000]] as const)
    await db("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values ($1, 'NG', $2, $3, $4)", [t, net, cls, ucr]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 100, 'test top-up', 'purchase', null)", [t]);
});

describe("text rules shared with the gateway", () => {
  it("counts parts the way the gateway cuts them", () => {
    expect(smsParts("a".repeat(160))).toEqual({ parts: 1, encoding: "gsm7" });
    expect(smsParts("a".repeat(161)).parts).toBe(2);
    expect(smsParts("a".repeat(306)).parts).toBe(2);
    expect(smsParts("a".repeat(307)).parts).toBe(3);
    expect(smsParts("€".repeat(80)).parts).toBe(1);
    // 152 septets then a two-septet character: it moves whole to the next part.
    expect(smsParts("a".repeat(152) + "€" + "a".repeat(150)).parts).toBe(2);
    expect(smsParts("a".repeat(152) + "€" + "a".repeat(152)).parts).toBe(3);
    expect(smsParts("é".repeat(10)).encoding).toBe("gsm7");
    expect(smsParts("ẹ".repeat(70))).toEqual({ parts: 1, encoding: "ucs2" });
    expect(smsParts("ẹ".repeat(71)).parts).toBe(2);
    // An emoji is two UTF-16 units and is never split.
    expect(smsParts("ẹ".repeat(66) + "😀" + "ẹ".repeat(3)).parts).toBe(2);
  });
  it("cleans up numbers and names Nigerian networks", () => {
    expect(normaliseMsisdn("0803 123 4567")).toBe("2348031234567");
    expect(normaliseMsisdn("+234 0803-123-4567")).toBe("2348031234567");
    expect(normaliseMsisdn("08031234")).toBeNull();
    expect(normaliseMsisdn("+447700900123")).toBe("447700900123");
    expect(numberPlace("2348031234567")).toEqual({ country: "NG", network: "mtn" });
    expect(numberPlace("2347025123456").network).toBe("mtn");
    expect(numberPlace("2348021234567").network).toBe("airtel");
    expect(numberPlace("2348051234567").network).toBe("glo");
    expect(numberPlace("2348091234567").network).toBe("9mobile");
    expect(numberPlace("2347091234567").network).toBe("other");
  });
  it("encrypts a text so it opens only for its business and its campaign", () => {
    const e = encryptSmsText(t, "campaign:x", "Hello");
    expect(decryptSmsText(t, "campaign:x", e)).toBe("Hello");
    expect(() => decryptSmsText(other, "campaign:x", e)).toThrow();
    expect(() => decryptSmsText(t, "campaign:y", e)).toThrow();
  });
});

describe("campaigns", () => {
  let cid: string;
  it("a marketing member makes a draft from an approved sender name; a salesperson can't", async () => {
    await expect(M.createCampaign(rep, meta, { name: "Sale", sender: "ShopNG", class: "marketing", text: "Hi" })).rejects.toThrow(ForbiddenError);
    no(await M.createCampaign(member, meta, { name: "Sale", sender: "NotOurs", class: "marketing", text: "Hi" }));
    no(await M.createCampaign(member, meta, { name: "Sale", sender: "ShopNG", class: "otp", text: "Hi" }));
    const { campaign } = ok(await M.createCampaign(member, meta, { name: "Sale", sender: "ShopNG", class: "marketing", text: "a".repeat(200) }));
    expect(campaign).toMatchObject({ status: "draft", parts: 2, encoding: "gsm7", recipients: 0 });
    cid = campaign.id;
    const [row] = await asOwner<{ text_enc: string }>("select text_enc from messaging.campaigns where id = $1", [cid]);
    expect(decryptSmsText(t, `campaign:${cid}`, row.text_enc)).toBe("a".repeat(200));
    expect(await M.listCampaigns(otherOwner)).not.toContainEqual(expect.objectContaining({ id: cid }));
  });
  it("adds numbers in one statement, skipping bad ones and repeats", async () => {
    const r = ok(await M.addCampaignNumbers(member, meta, { campaignId: cid,
      numbers: ["08031234567", "+2348031234567", "0802 123 4567", "08051234567", "08091234567", "07091234567", "123", "08031234568"] }));
    expect(r).toEqual({ added: 6, invalid: 1, repeated: 1, total: 6 });
    no(await M.addCampaignNumbers(otherOwner, meta, { campaignId: cid, numbers: ["08031234569"] }));
  });
  it("shows numbers and cost per network before Send", async () => {
    const b = ok(await M.campaignBreakdown(member, { campaignId: cid }));
    const by = Object.fromEntries(b.lines.map((l) => [l.network, l]));
    expect(by.mtn).toMatchObject({ numbers: 2, priceUcr: 3_000_000, costUcr: 2 * 2 * 3_000_000 });
    expect(by.airtel).toMatchObject({ numbers: 1, costUcr: 2 * 2_000_000 });
    expect(by.other.numbers).toBe(1);
    expect(b.totalUcr).toBe(12_000_000 + 4 * 2 * 2_000_000);
    expect(b.balanceUcr).toBe(100_000_000);
  });
  it("starts once; then its text, list and ceiling can't be changed by the business", async () => {
    no(await M.startCampaign(member, meta, { campaignId: cid, perMinute: 0 }));
    ok(await M.startCampaign(member, meta, { campaignId: cid, perMinute: 120 }));
    no(await M.startCampaign(member, meta, { campaignId: cid, perMinute: 120 }));
    no(await M.addCampaignNumbers(member, meta, { campaignId: cid, numbers: ["08031234569"] }));
    const inT = <R>(sql: string, args: unknown[]) => withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query(sql, args)) as Promise<R>;
    await expect(inT("update messaging.campaigns set text_enc = 'v1.a.b.c' where id = $1", [cid])).rejects.toThrow(/draft/);
    await expect(inT("update messaging.campaigns set platform_cap_per_minute = 60000 where id = $1", [cid])).rejects.toThrow(/ceiling/);
    await expect(inT("update messaging.campaigns set status = 'done' where id = $1", [cid])).rejects.toThrow();
    await expect(inT("insert into messaging.campaign_recipients(campaign_id, seq, tenant_id, msisdn) values ($1, 99, $2, 2348031230000)", [cid, t])).rejects.toThrow(/draft/);
    const [log] = await db<{ action: string }>("select action from platform.audit_log where target_id = $1 order by id desc limit 1", [cid]);
    expect(log.action).toBe("sms.campaign_started");
  });
  it("the gateway takes the numbers in order, saves each through gw_accept and marks the campaign done", async () => {
    const due = await asGateway<{ id: string; per_minute: number; senders: string[]; can_text: boolean }>("select * from messaging.gw_campaigns_due()");
    const mine = due.find((d) => d.id === cid)!;
    expect(mine).toMatchObject({ per_minute: 120, can_text: true, senders: ["ShopNG"] });
    const take = await asGateway<{ seq: number; msisdn: string }>("select * from messaging.gw_campaign_take($1, 10)", [cid]);
    expect(take.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    // Only its own class, and saved with the campaign's id.
    const item = (msisdn: string, over: Record<string, unknown> = {}) => ({ ref: randomBytes(8).toString("hex"), msisdn, country: "NG", network: "mtn",
      class: "marketing", sender: "ShopNG", parts: 2, encoding: "gsm7", expires_at: new Date(Date.now() + 86_400_000).toISOString(), text_enc: "v1.aa.bb.cc", ...over });
    const [{ r: bad }] = await asGateway<{ r: { ok: boolean; code: string } }>("select messaging.gw_accept('web', $1, $2::jsonb) r", [cid, JSON.stringify([item(take[0].msisdn, { class: "transactional" })])]);
    expect(bad).toMatchObject({ ok: false, code: "not_allowed" });
    const [{ r }] = await asGateway<{ r: { ok: boolean; ids: string[] } }>("select messaging.gw_accept('web', $1, $2::jsonb) r", [cid, JSON.stringify(take.slice(0, 5).map((x) => item(x.msisdn)))]);
    expect(r.ok).toBe(true);
    const [{ n }] = await asOwner<{ n: number }>("select count(*)::int n from messaging.messages where campaign_id = $1 and door = 'web'", [cid]);
    expect(n).toBe(5);
    const [{ s: st1 }] = await asGateway<{ s: string }>("select messaging.gw_campaign_mark($1, $2::jsonb, null) s",
      [cid, JSON.stringify([...take.slice(0, 5).map((x) => ({ seq: x.seq, ok: true })), { seq: 6, ok: false }])]);
    expect(st1).toBe("done");
    const c = (await M.listCampaigns(owner)).find((x) => x.id === cid)!;
    expect(c).toMatchObject({ status: "done", accepted: 5, refused: 1, recipients: 6 });
  });
  it("pauses for no credit, refuses to feed a paused campaign, and stopping cancels what hasn't gone", async () => {
    const { campaign } = ok(await M.createCampaign(owner, meta, { name: "Two", sender: "ShopNG", class: "transactional", text: "Your code" }));
    ok(await M.addCampaignNumbers(owner, meta, { campaignId: campaign.id, numbers: ["08031234567", "08021234567", "08051234567"] }));
    ok(await M.startCampaign(owner, meta, { campaignId: campaign.id }));
    const item = (msisdn: string) => ({ ref: randomBytes(8).toString("hex"), msisdn, country: "NG", network: "mtn", class: "transactional",
      sender: "ShopNG", parts: 1, encoding: "gsm7", expires_at: new Date(Date.now() + 86_400_000).toISOString(), text_enc: "v1.aa.bb.cc" });
    await asGateway("select messaging.gw_accept('web', $1, $2::jsonb)", [campaign.id, JSON.stringify([item("2348031234567")])]);
    expect(await asGateway<{ s: string }>("select messaging.gw_campaign_mark($1, $2::jsonb, 'no_credit') s", [campaign.id, JSON.stringify([{ seq: 1, ok: true }])]))
      .toEqual([{ s: "paused" }]);
    expect((await M.listCampaigns(owner)).find((x) => x.id === campaign.id)).toMatchObject({ status: "paused", statusReason: "no_credit" });
    expect(await asGateway("select * from messaging.gw_campaign_take($1, 10)", [campaign.id])).toEqual([]);
    const [{ r }] = await asGateway<{ r: { ok: boolean; code: string } }>("select messaging.gw_accept('web', $1, $2::jsonb) r", [campaign.id, JSON.stringify([item("2348021234567")])]);
    expect(r).toMatchObject({ ok: false, code: "no_login" });
    no(await M.setCampaignState(otherOwner, meta, { campaignId: campaign.id, action: "stop" }));
    ok(await M.setCampaignState(owner, meta, { campaignId: campaign.id, action: "resume" }));
    ok(await M.setCampaignState(owner, meta, { campaignId: campaign.id, action: "stop" }));
    const [{ status }] = await asOwner<{ status: string }>("select status from messaging.messages where campaign_id = $1", [campaign.id]);
    expect(status).toBe("cancelled");
    no(await M.setCampaignState(owner, meta, { campaignId: campaign.id, action: "resume" }));
  });
});
