import { describe, it, expect, beforeAll } from "vitest";
import { Client } from "pg";
import { randomBytes } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { decryptSmsText, encryptSmsText, normaliseMsisdn, numberPlace, smsParts } from "@/products/messaging/messaging/text";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withSystem, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";
import { recordOptOut } from "@/platform/privacy";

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
  // Every business role sends SMS since 20 Dec 2026; this person stands for someone whose business has SMS switched off.
  owner = await person(t, "owner"); member = await person(t, "marketing_member"); rep = { ...(await person(t, "sales")), products: { ...SMS, sms: false } };
  // Staff send within the owner's allowance (migration 0091); this member has no limit.
  await asOwner("insert into messaging.sms_allowances(tenant_id, user_id, kind, set_by) values ($1, $2, 'unlimited', $3)", [t, member.userId, owner.userId]);
  otherOwner = await person(other, "owner");
  const admin: Actor = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  const { id } = ok(await M.requestSenderId(owner, meta, { sender: "ShopNG" }));
  ok(await M.decideSenderId(admin, meta, { senderId: id, approve: true, transactional: true, documents: ["company_registration", "sender_authorisation"] }));
  await db("insert into messaging.transactional_businesses(tenant_id) select tenant_id from messaging.sender_ids where id = $1 on conflict do nothing", [id]);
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
  it("a marketing member makes a draft under a well-formed sender name; a salesperson can't", async () => {
    await expect(M.createCampaign(rep, meta, { name: "Sale", sender: "ShopNG", class: "marketing", text: "Hi" })).rejects.toThrow(ForbiddenError);
    // Any name may be used since 0124, but not one no network can carry or a generic one.
    no(await M.createCampaign(member, meta, { name: "Sale", sender: "Not!Ours", class: "marketing", text: "Hi" }));
    no(await M.createCampaign(member, meta, { name: "Sale", sender: "Info", class: "marketing", text: "Hi" }));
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
      numbers: ["08031234567", "+2348031234567", "0802 123 4567", "08051234567", "08091234567", "07091234567", "123", "08031234568"], consent: true }));
    expect(r).toEqual({ added: 6, invalid: 1, repeated: 1, optedOut: 0, total: 6 });
    no(await M.addCampaignNumbers(otherOwner, meta, { campaignId: cid, numbers: ["08031234569"], consent: true }));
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
    no(await M.addCampaignNumbers(member, meta, { campaignId: cid, numbers: ["08031234569"], consent: true }));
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
    ok(await M.addCampaignNumbers(owner, meta, { campaignId: campaign.id, numbers: ["08031234567", "08021234567", "08051234567"], consent: true }));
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

describe("campaign review fixes (S-066, S-068 to S-076)", () => {
  const draft = async (a: Actor, name = "Fix") => ok(await M.createCampaign(a, meta, { name, sender: "ShopNG", class: "marketing", text: "Hello" })).campaign.id;
  const inT = (tenant: string, user: string, sql: string, args: unknown[]) => withTenant({ tenantId: tenant, userId: user, role: "owner" }, (q) => q.query(sql, args));

  it("needs the uploader to confirm consent, and leaves out people on the shared opt-out list (S-066)", async () => {
    const id = await draft(owner, "Consent");
    expect(no(await M.addCampaignNumbers(owner, meta, { campaignId: id, numbers: ["08031110001"] })).field).toBe("consent");
    await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => recordOptOut(q, { phone: "08031110002", note: "asked by text" }));
    const r = ok(await M.addCampaignNumbers(owner, meta, { campaignId: id, numbers: ["08031110001", "+234 803 111 0002"], consent: true }));
    expect(r).toMatchObject({ added: 1, optedOut: 1, total: 1 });
    const [log] = await db<{ metadata: { consentConfirmed: boolean; optedOut: number } }>(
      "select metadata from platform.audit_log where target_id = $1 and action = 'sms.campaign_numbers_added'", [id]);
    expect(log.metadata).toMatchObject({ consentConfirmed: true, optedOut: 1 });
  });

  it("keeps another business out of a campaign by id, even in raw SQL (S-074, S-076)", async () => {
    const id = await draft(owner, "Mine");
    ok(await M.addCampaignNumbers(owner, meta, { campaignId: id, numbers: ["08031110003"], consent: true }));
    no(await M.campaignBreakdown(otherOwner, { campaignId: id }));
    no(await M.startCampaign(otherOwner, meta, { campaignId: id }));
    no(await M.setCampaignState(otherOwner, meta, { campaignId: id, action: "pause" }));
    await expect(M.setCampaignState(rep, meta, { campaignId: id, action: "stop" })).rejects.toThrow(ForbiddenError);
    // Another business's own tenant id on someone else's campaign: the composite key refuses it.
    await expect(inT(other, otherOwner.userId, "insert into messaging.campaign_recipients(campaign_id, seq, tenant_id, msisdn) values ($1, 50, $2, 2348031110004)", [id, other])).rejects.toThrow();
    // The app can't choose a number's state or a campaign's counters on insert.
    await expect(inT(t, owner.userId, "insert into messaging.campaign_recipients(campaign_id, seq, tenant_id, msisdn, state) values ($1, 51, $2, 2348031110005, 1)", [id, t])).rejects.toThrow(/permission/);
    await expect(inT(t, owner.userId, "insert into messaging.campaigns(tenant_id, name, sender, class, text_enc, parts, encoding, accepted) values ($1, 'x', 'ShopNG', 'marketing', 'v1.a.b.c', 1, 'gsm7', 5)", [t])).rejects.toThrow(/permission/);
    const [row] = await asOwner<{ created_by: string }>("select created_by from messaging.campaigns where id = $1", [id]);
    expect(row.created_by).toBe(owner.userId);
  });

  it("caps drafts, numbers waiting and campaigns running per business (S-070, S-071)", async () => {
    await db("with b as (insert into messaging.transactional_businesses(tenant_id) values ($1) on conflict do nothing) insert into messaging.sender_ids(tenant_id, sender, country, status, transactional, documents) values ($1, 'ShopNG', 'NG', 'approved', true, '{company_registration,sender_authorisation}')", [other]);
    await db("insert into messaging.campaign_limits(tenant_id, max_drafts, max_waiting, max_running) values ($1, 2, 3, 1)", [other]);
    const a = await draft(otherOwner, "A");
    await draft(otherOwner, "B");
    expect(no(await M.createCampaign(otherOwner, meta, { name: "C", sender: "ShopNG", class: "marketing", text: "Hi" })).error).toMatch(/too many draft/);
    expect(no(await M.addCampaignNumbers(otherOwner, meta, { campaignId: a, numbers: ["08031110010", "08031110011", "08031110012", "08031110013"], consent: true })).error)
      .toMatch(/too many numbers/);
    ok(await M.addCampaignNumbers(otherOwner, meta, { campaignId: a, numbers: ["08031110010"], consent: true }));
    await db("update messaging.campaign_limits set max_running = 0 where tenant_id = $1", [other]);
    expect(no(await M.startCampaign(otherOwner, meta, { campaignId: a })).error).toMatch(/as many campaigns running/);
    await db("update messaging.campaign_limits set max_running = 1, per_minute = 30 where tenant_id = $1", [other]);
    ok(await M.startCampaign(otherOwner, meta, { campaignId: a, perMinute: 600 }));
    const due = await asGateway<{ id: string; per_minute: number }>("select id, per_minute from messaging.gw_campaigns_due()");
    expect(due.find((d) => d.id === a)?.per_minute).toBe(30);
  });

  it("gives each number a random id that stays the same when taken again (S-073, S-068)", async () => {
    const id = await draft(owner, "Refs");
    ok(await M.addCampaignNumbers(owner, meta, { campaignId: id, numbers: ["08031110020", "08031110021"], consent: true }));
    ok(await M.startCampaign(owner, meta, { campaignId: id }));
    const one = await asGateway<{ seq: number; ref: string; accepted: boolean }>("select seq, ref, accepted from messaging.gw_campaign_take($1, 10)", [id]);
    expect(one.map((r) => r.ref)).toEqual((await asGateway<{ ref: string }>("select ref from messaging.gw_campaign_take($1, 10)", [id])).map((r) => r.ref));
    expect(one[0].ref).toMatch(/^[0-9a-f]{16}$/);
    expect(one[0].ref).not.toBe(one[1].ref);
    const item = { ref: one[0].ref, msisdn: "2348031110020", country: "NG", network: "mtn", class: "marketing", sender: "ShopNG", parts: 1,
      encoding: "gsm7", expires_at: new Date(Date.now() + 86_400_000).toISOString(), text_enc: "v1.aa.bb.cc" };
    await asGateway("select messaging.gw_accept('web', $1, $2::jsonb)", [id, JSON.stringify([item])]);
    const again = await asGateway<{ seq: number; accepted: boolean }>("select seq, accepted from messaging.gw_campaign_take($1, 10)", [id]);
    expect(again).toEqual([{ seq: 1, accepted: true }, { seq: 2, accepted: false }]);
    ok(await M.setCampaignState(owner, meta, { campaignId: id, action: "stop" }));
  });

  it("lets the super admin pause, stop and release a campaign; the business can't undo it (S-069, S-075)", async () => {
    const admin: Actor = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
    const id = await draft(owner, "Platform");
    ok(await M.addCampaignNumbers(owner, meta, { campaignId: id, numbers: ["08031110030"], consent: true }));
    ok(await M.startCampaign(owner, meta, { campaignId: id }));
    await expect(M.platformCampaignState(owner, meta, { campaignId: id, action: "pause", reason: "x" })).rejects.toThrow(ForbiddenError);
    ok(await M.platformCampaignState(admin, meta, { campaignId: id, action: "pause", reason: "Phishing reports" }));
    no(await M.setCampaignState(owner, meta, { campaignId: id, action: "resume" }));
    // A campaign the feeder held for review: resuming it as the platform marks it reviewed.
    await asOwner("update messaging.campaigns set status_reason = 'review' where id = $1", [id]);
    no(await M.setCampaignState(owner, meta, { campaignId: id, action: "resume" }));
    ok(await M.platformCampaignState(admin, meta, { campaignId: id, action: "resume", reason: "Checked the text" }));
    const [c] = await asOwner<{ status: string; reviewed: boolean }>("select status, reviewed from messaging.campaigns where id = $1", [id]);
    expect(c).toEqual({ status: "running", reviewed: true });
    // Stop cancels held messages too.
    const item = { ref: randomBytes(8).toString("hex"), msisdn: "2348031110030", country: "NG", network: "mtn", class: "marketing", sender: "ShopNG",
      parts: 1, encoding: "gsm7", held: true, expires_at: new Date(Date.now() + 86_400_000).toISOString(), text_enc: "v1.aa.bb.cc" };
    await asGateway("select messaging.gw_accept('web', $1, $2::jsonb)", [id, JSON.stringify([item])]);
    ok(await M.platformCampaignState(admin, meta, { campaignId: id, action: "stop", reason: "Done checking" }));
    const [m] = await asOwner<{ status: string }>("select status from messaging.messages where campaign_id = $1", [id]);
    expect(m.status).toBe("cancelled");
    const [log] = await db<{ action: string; tenant_id: string }>("select action, tenant_id from platform.audit_log where target_id = $1 order by id desc limit 1", [id]);
    expect(log).toEqual({ action: "sms.campaign_platform_stop", tenant_id: t });
  });

  it("forgets old drafts after 30 days and old lists and texts 90 days after a campaign ends (S-072)", async () => {
    const old = await draft(owner, "Old");
    ok(await M.addCampaignNumbers(owner, meta, { campaignId: old, numbers: ["08031110040"], consent: true }));
    const ended = await draft(owner, "Ended");
    ok(await M.addCampaignNumbers(owner, meta, { campaignId: ended, numbers: ["08031110041"], consent: true }));
    ok(await M.startCampaign(owner, meta, { campaignId: ended }));
    ok(await M.setCampaignState(owner, meta, { campaignId: ended, action: "stop" }));
    await asOwner("update messaging.campaigns set created_at = now() - interval '31 days' where id = $1", [old]);
    await asOwner("update messaging.campaigns set finished_at = now() - interval '91 days' where id = $1", [ended]);
    await asOwner("select messaging.purge_old_texts()", []);
    expect(await asOwner("select 1 from messaging.campaigns where id = $1", [old])).toEqual([]);
    const [e] = await asOwner<{ text_enc: string; n: number }>(
      "select text_enc, (select count(*)::int from messaging.campaign_recipients where campaign_id = $1) n from messaging.campaigns where id = $1", [ended]);
    expect(e).toEqual({ text_enc: "", n: 0 });
  });
});

describe("opt-out check at send time (S-180, owner's decision 14 Dec 2026)", () => {
  const take = (id: string) => asGateway<{ seq: number; msisdn: string }>("select seq, msisdn::text from messaging.gw_campaign_take($1, 100)", [id]);
  const optOut = (phone: string) => withTenant({ tenantId: other, userId: otherOwner.userId, role: "owner" }, (q) => recordOptOut(q, { phone, note: "STOP" }));
  const make = async (name: string, numbers: string[]) => {
    const { campaign } = ok(await M.createCampaign(owner, meta, { name, sender: "ShopNG", class: "marketing", text: "Hi" }));
    ok(await M.addCampaignNumbers(owner, meta, { campaignId: campaign.id, numbers, consent: true }));
    return campaign.id;
  };

  it("leaves out someone who opted out after the upload, uncharged, before the gateway can take them", async () => {
    const id = await make("Late STOP", ["+2348031119001", "+2348031119002", "+2348031119003"]);
    await optOut("+2348031119002"); // after the upload, from another business
    ok(await M.startCampaign(owner, meta, { campaignId: id }));
    expect((await take(id)).map((r) => r.msisdn)).toEqual(["2348031119001", "2348031119003"]);
    expect(await M.getCampaign(owner, id)).toMatchObject({ refused: 1, optedOut: 1 });
    ok(await M.setCampaignState(owner, meta, { campaignId: id, action: "stop" }));
  });

  it("gives the gateway nothing on an old check, and the job checks again from the first waiting number (S-190)", async () => {
    const id = await make("Unchecked", ["+2348031119011", "+2348031119012"]);
    ok(await M.startCampaign(owner, meta, { campaignId: id }));
    ok(await M.setCampaignState(owner, meta, { campaignId: id, action: "pause" }));
    // An opt-out while paused: resuming checks everything not yet sent again.
    await optOut("+2348031119011");
    ok(await M.setCampaignState(owner, meta, { campaignId: id, action: "resume" }));
    expect((await take(id)).map((r) => r.msisdn)).toEqual(["2348031119012"]);
    // A check over 15 minutes old (a night hold, an outage): the gateway waits for a fresh one.
    await asOwner("update messaging.campaigns set screened_at = now() - interval '20 minutes' where id = $1", [id]);
    expect(await take(id)).toEqual([]);
    expect((await M.screenCampaignOptOuts()).failed).toBe(0);
    expect((await take(id)).map((x) => x.msisdn)).toEqual(["2348031119012"]);
    ok(await M.setCampaignState(owner, meta, { campaignId: id, action: "stop" }));
  });

  it("doesn't release a campaign scheduled for later until shortly before it starts (S-190)", async () => {
    const id = await make("Later", ["+2348031119031"]);
    ok(await M.startCampaign(owner, meta, { campaignId: id, startAt: new Date(Date.now() + 3 * 3600_000) }));
    expect((await asOwner<{ screened_at: Date | null }>("select screened_at from messaging.campaigns where id = $1", [id]))[0].screened_at).toBeNull();
    await M.screenCampaignOptOuts();
    expect((await asOwner<{ screened_at: Date | null }>("select screened_at from messaging.campaigns where id = $1", [id]))[0].screened_at).toBeNull();
    ok(await M.setCampaignState(owner, meta, { campaignId: id, action: "stop" }));
  });

  it("refuses a check that started before a number still waiting (S-191)", async () => {
    const id = await make("Old start", ["+2348031119041", "+2348031119042"]);
    ok(await M.startCampaign(owner, meta, { campaignId: id }));
    const sys = (sql: string, args: unknown[]) => withSystem(t, (q) => q.query(sql, args));
    // From seq 1 means seq 1 was never read: nothing is recorded.
    await asOwner("update messaging.campaigns set screened_seq = 0, screened_at = null where id = $1", [id]);
    expect((await sys("select messaging.screen_campaign($1, 1, 2, '{}') n", [id])).rows[0].n).toBe(0);
    expect((await asOwner<{ s: number }>("select screened_seq s from messaging.campaigns where id = $1", [id]))[0].s).toBe(0);
    ok(await M.setCampaignState(owner, meta, { campaignId: id, action: "stop" }));
  });

  it("lets only the scheduled job record a check: no business can release its own numbers unchecked", async () => {
    const id = await make("No bypass", ["+2348031119021"]);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("select messaging.screen_campaign($1, 0, 999, '{}')", [id]))).rejects.toThrow(/scheduled job/);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("update messaging.campaigns set screened_seq = 999 where id = $1", [id]))).rejects.toThrow(/permission/);
    await expect(asGateway("select messaging.screen_campaign($1, 0, 999, '{}')", [id])).rejects.toThrow(/permission/);
    const staff = await makeUser(null, "super_admin");
    await expect(withPlatform({ userId: staff }, (q) => q.query("select * from messaging.campaigns_to_screen()"))).rejects.toThrow(/scheduled job/);
  });
});

