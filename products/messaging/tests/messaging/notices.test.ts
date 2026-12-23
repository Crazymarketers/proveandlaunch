import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "pg";
import { randomBytes, randomUUID } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { encryptSmsText } from "@/products/messaging/messaging/text";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { publish } from "@/shared/events/outbox";
import { dispatchEvents } from "@/shared/events/consume";
import { withPlatform, withSystem, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * BetaSMS spec, phase 4a (migration 0099): notices for a business (who sees which is row-level security), banners the
 * super admin posts, spending alerts (the owner's and ours), and sensitive campaigns whose text only the owner and
 * the maker may read. Isolation and permissions first, then what each one does.
 */

const meta = { ip: "203.0.113.99", userAgent: "vitest notices" };
const SMS = { prove: false, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const asBiz = (a: Actor) => ({ tenantId: a.tenantId!, userId: a.userId, role: a.role as "owner" });
async function asGateway<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}

let t: string, other: string, owner: Actor, lead: Actor, member: Actor, otherOwner: Actor, admin: Actor, key: string;
const person = async (tenant: string, role: Actor["role"]): Promise<Actor> => ({ userId: await makeUser(tenant, role), tenantId: tenant, role, products: SMS });
/** A fresh Nigerian number, so the shared opt-out list other tests write to can't drop it. */
const rnd = () => `234803${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;
const kinds = async (a: Actor) => (await M.myNotices(a)).notices.map((n) => n.kind);

beforeAll(async () => {
  process.env.SMS_TEXT_KEY = Buffer.alloc(32, 7).toString("base64");
  t = await makeTenant("Notices Ltd"); other = await makeTenant("Other Notices Ltd");
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, other], JSON.stringify(SMS)]);
  owner = await person(t, "owner"); lead = await person(t, "marketing_lead"); member = await person(t, "marketing_member"); otherOwner = await person(other, "owner");
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  await asOwner("insert into messaging.sms_allowances(tenant_id, user_id, kind, set_by) values ($1, $2, 'unlimited', $3)", [t, member.userId, owner.userId]);
  await db("insert into messaging.sender_ids(tenant_id, sender, country, status) values ($1, 'NoticeNG', 'NG', 'approved')", [t]);
  await db("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values ($1, 'NG', '*', '*', 2000000)", [t]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 1000, 'test top-up', 'purchase', null)", [t]);
  key = (await asOwner<{ id: string }>("insert into messaging.api_keys(tenant_id, label, prefix, secret_hash, mode) values ($1, 'k', $2, $3, 'live') returning id",
    [t, randomBytes(5).toString("hex"), randomBytes(32).toString("hex")]))[0].id;
});
afterAll(async () => {
  await asOwner("update messaging.notice_settings set campaign_over_ucr = null, day_over_ucr = null, low_balance_credits = 500, checked_at = null where id = 1");
  await asOwner("update messaging.banners set ended_at = now() where ended_at is null");
});

describe("notices: who sees them", () => {
  it("shows each notice only to its audience and only in its own business", async () => {
    await withSystem(t, (q) => M.addNotice(q, { tenantId: t, audience: "owner", kind: "low_balance", text: "Owner only", dedupe: "test:owner" }));
    await withSystem(t, (q) => M.addNotice(q, { tenantId: t, audience: "managers", kind: "sender_decided", text: "Managers", dedupe: "test:managers" }));
    await withSystem(t, (q) => M.addNotice(q, { tenantId: t, audience: "person", userId: member.userId, kind: "campaign_done", text: "Member", dedupe: "test:member" }));
    await withSystem(t, (q) => M.addNotice(q, { tenantId: t, audience: "everyone", kind: "campaign_paused", text: "All", dedupe: "test:all" }));
    // A second notice with the same dedupe key is dropped.
    await withSystem(t, (q) => M.addNotice(q, { tenantId: t, audience: "everyone", kind: "campaign_paused", text: "All again", dedupe: "test:all" }));
    expect(await kinds(owner)).toEqual(expect.arrayContaining(["low_balance", "sender_decided", "campaign_paused"]));
    expect(await kinds(owner)).not.toContain("campaign_done");
    expect((await kinds(lead)).sort()).toEqual(["campaign_paused", "sender_decided"]);
    expect((await kinds(member)).sort()).toEqual(["campaign_done", "campaign_paused"]);
    expect(await kinds(otherOwner)).toEqual([]);
    expect((await M.myNotices(owner)).notices.filter((n) => n.text.startsWith("All"))).toHaveLength(1);
  });

  it("lets a business write only a big-campaign notice for its owner, never one in the platform's name", async () => {
    await expect(withTenant(asBiz(member), (q) => q.query("insert into messaging.notices(tenant_id, audience, kind, text) values ($1, 'everyone', 'topup_paid', 'Free credits!')", [t])))
      .rejects.toThrow(/row-level security/);
    await expect(withTenant(asBiz(member), (q) => q.query("insert into messaging.notices(tenant_id, audience, kind, text) values ($1, 'owner', 'big_campaign', 'x')", [other])))
      .rejects.toThrow(/row-level security/);
    // Only with the campaign's own key (S-287), so nobody can take the owner's low-balance or event keys first.
    await expect(withTenant(asBiz(member), (q) => q.query("insert into messaging.notices(tenant_id, audience, kind, text, dedupe) values ($1, 'owner', 'big_campaign', 'x', $2)", [t, `low_balance:${new Date().toISOString().slice(0, 10)}`])))
      .rejects.toThrow(/row-level security/);
    const cid = randomUUID();
    await withTenant(asBiz(member), (q) => q.query("insert into messaging.notices(tenant_id, audience, kind, text, link, dedupe) values ($1, 'owner', 'big_campaign', 'ok', $2, $3)",
      [t, `/sms/campaigns/${cid}`, `big_campaign:${cid}`]));
    // Staff outside a support session neither read nor write a business's notices (S-286).
    expect((await withPlatform({ userId: admin.userId }, (q) => q.query("select 1 from messaging.notices where tenant_id = $1", [t]))).rowCount).toBe(0);
    // Links stay inside the SMS area.
    await expect(withSystem(t, (q) => M.addNotice(q, { tenantId: t, audience: "owner", kind: "low_balance", text: "x", link: "https://evil.example" }))).rejects.toThrow();
  });

  it("marks read only your own notices, and the unread count follows", async () => {
    const before = await withTenant(asBiz(lead), (q) => M.unreadNotices(q));
    expect(before).toBeGreaterThan(0);
    ok(await M.markNoticesRead(lead));
    expect(await withTenant(asBiz(lead), (q) => M.unreadNotices(q))).toBe(0);
    expect(await withTenant(asBiz(owner), (q) => M.unreadNotices(q))).toBeGreaterThan(0);
    await expect(withTenant(asBiz(lead), (q) => q.query("insert into messaging.notice_reads(notice_id, tenant_id, user_id) select id, tenant_id, $1 from messaging.notices limit 1", [owner.userId])))
      .rejects.toThrow(/row-level security/);
  });

  it("tells the managers when a sender name is decided and the sender when a campaign finishes or we pause it", async () => {
    const [{ id: sid }] = await db<{ id: string }>("insert into messaging.sender_ids(tenant_id, sender, country) values ($1, 'NewName', 'NG') returning id", [t]);
    await db("update messaging.sender_ids set status = 'refused', note = 'Not registered', decided_at = now() where id = $1", [sid]);
    const n = (await M.myNotices(lead)).notices.find((x) => x.kind === "sender_decided" && x.text.includes("NewName"))!;
    expect(n.text).toMatch(/wasn't approved\. Not registered/);
    expect(n.link).toBe("/sms/senders");
    const c = ok(await M.createCampaign(member, meta, { name: "Done soon", sender: "NoticeNG", class: "marketing", text: "Hello" })).campaign;
    await asOwner("update messaging.campaigns set started_by = $2, status = 'running' where id = $1", [c.id, member.userId]);
    await asOwner("update messaging.campaigns set status = 'paused', status_reason = 'by_platform' where id = $1", [c.id]);
    await asOwner("update messaging.campaigns set status = 'done', status_reason = null where id = $1", [c.id]);
    const mine = (await M.myNotices(member)).notices.filter((x) => x.link === `/sms/campaigns/${c.id}`).map((x) => x.kind);
    expect(mine.sort()).toEqual(["campaign_done", "campaign_paused"]);
    expect((await kinds(lead))).not.toContain("campaign_done");
  });

  it("turns a paid top-up and a decided ID check into notices for the owner, once", async () => {
    await withTenant(asBiz(owner), (q) => publish(q, { type: "credits.purchased", tenantId: t, payload: { businessId: t, credits: 2500, amountCents: 0 } }));
    await withTenant(asBiz(owner), (q) => publish(q, { type: "kyc.decided", tenantId: t, payload: { businessId: t, level: 2, approved: true } }));
    await dispatchEvents();
    await dispatchEvents();
    const all = (await M.myNotices(owner)).notices;
    expect(all.filter((n) => n.kind === "topup_paid" && n.text.includes("2,500"))).toHaveLength(1);
    expect(all.filter((n) => n.kind === "kyc_decided" && n.text.includes("level 2"))).toHaveLength(1);
    expect((await kinds(lead))).not.toContain("topup_paid");
  });
});

describe("banners", () => {
  it("only the super admin posts them; a business reads only its own live ones", async () => {
    await expect(M.saveBanner(owner, meta, { tone: "info", text: "Hello all", hours: 1 })).rejects.toThrow(ForbiddenError);
    expect((await M.saveBanner(admin, meta, { tone: "info", text: "Bad link", link: "javascript:alert(1)", hours: 1 })).ok).toBe(false);
    const all = ok(await M.saveBanner(admin, meta, { tone: "issue", text: "MTN delivery is slow right now", hours: 2 })).id;
    const one = ok(await M.saveBanner(admin, meta, { tone: "promo", text: "10% extra on top-ups", link: "/sms/wallet", tenantIds: [other], hours: 2 })).id;
    const later = ok(await M.saveBanner(admin, meta, { tone: "info", text: "Maintenance tomorrow", startsAt: new Date(Date.now() + 86_400_000), hours: 2 })).id;
    const mine = await withTenant(asBiz(member), (q) => M.myBanners(q));
    expect(mine.map((b) => b.id)).toContain(all);
    expect(mine.map((b) => b.id)).not.toContain(one);
    expect(mine.map((b) => b.id)).not.toContain(later);
    expect((await withTenant(asBiz(otherOwner), (q) => M.myBanners(q))).map((b) => b.id)).toEqual(expect.arrayContaining([all, one]));
    // The table itself is platform-only, so a business never sees who else a banner went to.
    expect((await withTenant(asBiz(owner), (q) => q.query("select * from messaging.banners"))).rowCount).toBe(0);
    ok(await M.endBanner(admin, meta, { id: all }));
    expect((await withTenant(asBiz(member), (q) => M.myBanners(q))).map((b) => b.id)).not.toContain(all);
    expect((await db("select 1 from platform.audit_log where action = 'sms.banner_posted' and target_id = $1", [one])).length).toBe(1);
  });
});

describe("spending alerts", () => {
  it("only the owner sets the business's levels", async () => {
    await expect(M.setOwnerAlerts(lead, meta, { lowBalanceCredits: 10, campaignOverCredits: null })).rejects.toThrow(ForbiddenError);
    await expect(withTenant(asBiz(lead), (q) => q.query("insert into messaging.owner_alerts(tenant_id, low_balance_credits, updated_by) values ($1, 1, $2)", [t, lead.userId])))
      .rejects.toThrow(/row-level security/);
    ok(await M.setOwnerAlerts(owner, meta, { lowBalanceCredits: null, campaignOverCredits: 3 }));
    expect(await M.ownerAlerts(owner)).toMatchObject({ lowBalanceCredits: 500, campaignOverCredits: 3, ownLowBalance: false });
    await expect(M.setNoticeSettings(owner, meta, { campaignOverCredits: 1, dayOverCredits: null, lowBalanceCredits: null })).rejects.toThrow(ForbiddenError);
  });

  it("tells the owner when someone else starts a big campaign, and raises our alert over the platform's level", async () => {
    ok(await M.setNoticeSettings(admin, meta, { campaignOverCredits: 4, dayOverCredits: null, lowBalanceCredits: 500 }));
    const c = ok(await M.createCampaign(member, meta, { name: "Big one", sender: "NoticeNG", class: "marketing", text: "Hi" })).campaign;
    ok(await M.addCampaignNumbers(member, meta, { campaignId: c.id, numbers: [rnd(), rnd(), rnd()], consent: true }));
    ok(await M.startCampaign(member, meta, { campaignId: c.id, perMinute: 60 }));
    expect((await M.myNotices(owner)).notices.some((n) => n.kind === "big_campaign" && n.text.includes("Big one"))).toBe(true);
    expect((await db("select 1 from admin.security_alerts where detail->>'ref' = $1", [`sms-big-campaign:${c.id}`])).length).toBe(1);
  });

  it("checks spending hourly: a low balance notice once a day, our alert for a big day", async () => {
    ok(await M.setNoticeSettings(admin, meta, { campaignOverCredits: null, dayOverCredits: 1, lowBalanceCredits: 500 }));
    ok(await M.setOwnerAlerts(owner, meta, { lowBalanceCredits: 5000, campaignOverCredits: null }));
    const ref = randomBytes(8).toString("hex");
    await asGateway("select messaging.gw_accept('http', $1, $2::jsonb)", [key, JSON.stringify([{ ref, msisdn: "2348031110009", country: "NG", network: "mtn", class: "marketing",
      sender: "NoticeNG", parts: 1, encoding: "gsm7", expires_at: new Date(Date.now() + 3_600_000).toISOString(), text_enc: encryptSmsText(t, ref, "x") }])]);
    await asOwner("update messaging.notice_settings set checked_at = null where id = 1");
    const r = await M.checkSmsSpending();
    expect(r.ran).toBe(true);
    expect((await M.checkSmsSpending()).ran).toBe(false);
    await asOwner("update messaging.notice_settings set checked_at = null where id = 1");
    await M.checkSmsSpending();
    expect((await M.myNotices(owner)).notices.filter((n) => n.kind === "low_balance" && n.text.includes("5,000"))).toHaveLength(1);
    const day = new Date().toISOString().slice(0, 10);
    expect((await db("select 1 from admin.security_alerts where detail->>'ref' = $1", [`sms-big-day:${t}:${day}`])).length).toBe(1);
  });
});

describe("sensitive campaigns", () => {
  it("hides the text from everyone but the owner and the maker, in downloads and retries", async () => {
    const c = ok(await M.createCampaign(member, meta, { name: "Payroll", sender: "NoticeNG", class: "marketing", text: "Salary paid", sensitive: true })).campaign;
    expect(c.sensitive).toBe(true);
    // It can't be switched off afterwards (no update grant).
    await expect(withTenant(asBiz(member), (q) => q.query("update messaging.campaigns set sensitive = false where id = $1", [c.id]))).rejects.toThrow(/permission denied/);
    const ref = randomBytes(8).toString("hex");
    await asGateway("select messaging.gw_accept('http', $1, $2::jsonb)", [key, JSON.stringify([{ ref, msisdn: "2348031110010", country: "NG", network: "mtn", class: "marketing",
      sender: "NoticeNG", parts: 1, encoding: "gsm7", expires_at: new Date(Date.now() + 3_600_000).toISOString(), text_enc: encryptSmsText(t, ref, "Salary paid") }])]);
    await asOwner("update messaging.messages set campaign_id = $2, door = 'web', api_key_id = null where ref = $1", [ref, c.id]);
    const [{ id: mid }] = await db<{ id: string }>("select id::text from messaging.messages where ref = $1", [ref]);
    const partner = randomUUID();
    await db("insert into messaging.partners(id, name, kind, host, port, currency, status) values ($1, $2, 'smpp', 'smsc.example.test', 2775, 'NGN', 'active')", [partner, `Notice ${partner.slice(0, 8)}`]);
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id: Number(mid), status: "submitted", partner_id: partner, partner_ref: `r${mid}` }])]);
    await asGateway("select messaging.gw_mark($1::jsonb)", [JSON.stringify([{ id: Number(mid), status: "failed", error_code: "8" }])]);
    const line = async (a: Actor) => ((await M.smsReportCsv(a, {}, meta)) ?? "").split("\r\n").find((l) => l.includes(ref)) ?? "";
    expect(await line(owner)).toContain("Salary paid");
    expect(await line(member)).toContain("Salary paid");
    expect(await line(lead)).toContain("(sensitive: hidden)");
    expect(await line(lead)).not.toContain("Salary paid");
    const byLead = await M.retryFailedMessages(lead, meta, { ids: [ref], consent: true });
    expect(byLead.ok).toBe(false);
    const byOwner = ok(await M.retryFailedMessages(owner, meta, { ids: [ref], consent: true }));
    expect(byOwner.drafts).toHaveLength(1);
    // The retry draft stays sensitive (S-283).
    expect((await db<{ sensitive: boolean }>("select sensitive from messaging.campaigns where id = $1", [byOwner.drafts[0].campaignId]))[0].sensitive).toBe(true);
  });

  it("lets only the owner and the maker fill or send a sensitive campaign (S-282)", async () => {
    const c = ok(await M.createCampaign(member, meta, { name: "Secret", sender: "NoticeNG", class: "marketing", text: "PIN reset", sensitive: true })).campaign;
    const r1 = await M.addCampaignNumbers(lead, meta, { campaignId: c.id, numbers: [rnd()], consent: true });
    expect(r1.ok ? "" : r1.error).toMatch(/sensitive/);
    // The database refuses it too, whatever the app does.
    await expect(withTenant(asBiz(lead), (q) => q.query("insert into messaging.campaign_recipients(campaign_id, seq, tenant_id, msisdn) values ($1, 1, $2, 2348031234000)", [c.id, t])))
      .rejects.toThrow(/row-level security/);
    ok(await M.addCampaignNumbers(member, meta, { campaignId: c.id, numbers: [rnd()], consent: true }));
    const r2 = await M.startCampaign(lead, meta, { campaignId: c.id, perMinute: 60 });
    expect(r2.ok ? "" : r2.error).toMatch(/sensitive/);
    ok(await M.startCampaign(member, meta, { campaignId: c.id, perMinute: 60 }));
    // Pausing reveals nothing, so anyone who sees it may pause it; resuming is the maker's or the owner's.
    ok(await M.setCampaignState(lead, meta, { campaignId: c.id, action: "pause" }));
    expect((await M.setCampaignState(lead, meta, { campaignId: c.id, action: "resume" })).ok).toBe(false);
    ok(await M.setCampaignState(owner, meta, { campaignId: c.id, action: "resume" }));
  });
});
