import { describe, it, expect, beforeAll } from "vitest";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withTenant } from "@/shared/db/tenant";
import { asOwner, makeTenant, makeUser, PLATFORM_ACTOR } from "../../../../tests/helpers/fixtures";

/*
 * SMS for every department (owner, 20 Dec 2026): each department sends from its own space, the owner gives each staff
 * member an allowance, and the reports show each person only what they may see. Isolation and permission tests first:
 * a salesperson never sees marketing's campaigns or messages, a lead sees their department, the owner sees all, API
 * traffic only the SMS managers, nobody sets their own allowance, and the super admin's traffic view never returns a
 * text or a whole number. Kenya (KE) is used so no other test's sender names get in the way.
 */

const meta = { ip: "203.0.113.90", userAgent: "vitest departments" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
let t: string, other: string;
let owner: Actor, mlead: Actor, member: Actor, sales: Actor, salesLead: Actor, research: Actor, desk: Actor, otherOwner: Actor, admin: Actor;
const person = async (tenant: string, role: Actor["role"]): Promise<Actor> => ({ userId: await makeUser(tenant, role), tenantId: tenant, role, products: SMS });
let refSeq = 0;
const ref = () => (++refSeq).toString(16).padStart(16, "0").replace(/^0/, "d");

/** Puts a sent message on a campaign straight in the table (as the gateway would), so reports have something to read. */
async function message(tenant: string, campaign: string | null, status: string, network = "safaricom", door = "web") {
  const login = door === "smpp" ? (await asOwner<{ id: string }>(`insert into messaging.smpp_logins(tenant_id, system_id, password_hash, label, allowed_cidrs, status)
    values ($1, $2, '$argon2id$x', 'x', '{203.0.113.0/24}', 'disabled') returning id::text`, [tenant, "s" + Math.random().toString(36).slice(2, 9)]))[0].id : null;
  await asOwner(`insert into messaging.messages(tenant_id, ref, door, login_id, campaign_id, sender, msisdn, country, network, class, parts, encoding,
      status, price_ucr, expires_at, submitted_at, done_at)
    values ($1, $2, $3, $4, $5, 'ShopKE', 254712345678, 'KE', $6, 'marketing', 1, 'gsm7', $7, 2000000, now() + interval '1 day', now(), now())`,
    [tenant, ref(), door, login, campaign, network, status]);
}

/** A draft made by `who` through the real action (so department and maker come from their session). */
async function draft(who: Actor, name: string): Promise<string> {
  return ok(await M.createCampaign(who, meta, { name, sender: "ShopKE", class: "marketing", text: "Hello from the shop" })).campaign.id;
}

beforeAll(async () => {
  process.env.SMS_TEXT_KEY = Buffer.alloc(32, 3).toString("base64");
  t = await makeTenant(); other = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, other], JSON.stringify(SMS)]);
  owner = await person(t, "owner"); mlead = await person(t, "marketing_lead"); member = await person(t, "marketing_member");
  sales = await person(t, "sales"); salesLead = await person(t, "sales_manager"); research = await person(t, "research");
  desk = await person(t, "front_desk"); otherOwner = await person(other, "owner");
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  await asOwner(`insert into messaging.sender_ids(tenant_id, sender, country, status) values ($1, 'ShopKE', 'KE', 'approved'), ($2, 'ShopKE', 'KE', 'approved')`, [t, other]);
  await asOwner("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values ($1, 'NG', '*', '*', 2000000)", [t]);
  await asOwner("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 1000, 'test top-up', 'purchase', null)", [t]);
});

describe("SMS departments: who sees which campaigns", () => {
  let mk: string, sl: string;
  beforeAll(async () => {
    mk = await draft(member, "Member promo");
    sl = await draft(sales, "Sales follow-up");
  });

  it("records the department from the session, not from what the app sends", async () => {
    const rows = await asOwner<{ name: string; department: string; created_by: string }>(
      "select name, department, created_by::text from messaging.campaigns where id = any($1) order by name", [[mk, sl]]);
    expect(rows).toEqual([
      { name: "Member promo", department: "marketing", created_by: member.userId },
      { name: "Sales follow-up", department: "sales", created_by: sales.userId }]);
    // Even the app role writing a department straight in gets the session's.
    await withTenant({ tenantId: t, userId: research.userId, role: "research" }, (q) => q.query(
      "insert into messaging.campaigns(tenant_id, name, sender, class, text_enc, parts, encoding, department) values ($1,'Forged','ShopKE','marketing','v1.x',1,'gsm7','owner')", [t]));
    expect((await asOwner<{ department: string }>("select department from messaging.campaigns where name = 'Forged' and tenant_id = $1", [t]))[0].department).toBe("research");
  });

  it("shows a member only their own campaigns, a lead their department's, and the owner all", async () => {
    const names = async (a: Actor) => (await M.listCampaigns(a)).map((c) => c.name).sort();
    expect(await names(member)).toEqual(["Member promo"]);
    expect(await names(sales)).toEqual(["Sales follow-up"]);
    expect(await names(mlead)).toEqual(["Member promo"]);
    expect(await names(salesLead)).toEqual(["Sales follow-up"]);
    expect(await names(desk)).toEqual([]);
    expect(await names(owner)).toEqual(["Forged", "Member promo", "Sales follow-up"]);
    expect(await names(otherOwner)).toEqual([]);
    expect(await M.getCampaign(sales, mk)).toBeNull();
  });

  it("won't let someone start, pause or stop a campaign they can't see", async () => {
    const r = await M.setCampaignState(sales, meta, { campaignId: mk, action: "stop" });
    expect(r.ok).toBe(false);
    expect((await asOwner<{ status: string }>("select status from messaging.campaigns where id = $1", [mk]))[0].status).toBe("draft");
    // Nor add numbers to it.
    expect((await M.addCampaignNumbers(sales, meta, { campaignId: mk, numbers: ["0803 123 4567"], consent: true })).ok).toBe(false);
  });

  it("refuses roles outside the business and businesses without SMS", async () => {
    await expect(M.listCampaigns({ ...sales, products: { ...SMS, sms: false } })).rejects.toThrow(ForbiddenError);
  });
});

describe("SMS allowances", () => {
  it("lets only the owner set them, never for themselves or another owner", async () => {
    await expect(M.setAllowance(mlead, meta, { userId: member.userId, kind: "unlimited" })).rejects.toThrow(ForbiddenError);
    expect((await M.setAllowance(owner, meta, { userId: owner.userId, kind: "unlimited" })).ok).toBe(false);
    expect((await M.setAllowance(otherOwner, meta, { userId: sales.userId, kind: "unlimited" })).ok).toBe(false);
    expect((await M.setAllowance(owner, meta, { userId: sales.userId, kind: "monthly" })).ok).toBe(false);
    const r = await M.setAllowance(owner, meta, { userId: sales.userId, kind: "monthly", credits: 3 });
    expect(r.ok).toBe(true);
    const a = await asOwner<{ action: string; metadata: { to: { kind: string; credits: number } } }>(
      "select action, metadata from platform.audit_log where target_id = $1 and action = 'sms.allowance_set' order by at desc limit 1", [sales.userId]);
    expect(a[0].metadata.to).toEqual({ kind: "monthly", credits: 3 });
  });

  it("can't be set by a person for themselves straight in the database either (rule 3)", async () => {
    await expect(withTenant({ tenantId: t, userId: sales.userId, role: "sales" }, (q) => q.query(
      "update messaging.sms_allowances set credits_ucr = 999000000 where user_id = $1", [sales.userId]))).rejects.toThrow(/row-level security/);
    await expect(withTenant({ tenantId: t, userId: desk.userId, role: "front_desk" }, (q) => q.query(
      "insert into messaging.sms_allowances(tenant_id, user_id, kind, set_by) values ($1, $2, 'unlimited', $2)", [t, desk.userId]))).rejects.toThrow();
    // An owner can't write one in someone else's name either.
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query(
      "insert into messaging.sms_allowances(tenant_id, user_id, kind, set_by) values ($1, $2, 'unlimited', $3)", [t, desk.userId, mlead.userId]))).rejects.toThrow();
  });

  it("shows a person only their own, and the owner everyone's", async () => {
    expect((await M.myAllowance(sales)).kind).toBe("monthly");
    expect((await M.myAllowance(desk)).kind).toBe("none");
    expect((await M.myAllowance(owner)).kind).toBe("owner");
    const rows = await withTenant({ tenantId: t, userId: desk.userId, role: "front_desk" }, (q) => q.query("select user_id from messaging.sms_allowances"));
    expect(rows.rowCount).toBe(0);
    const all = await M.listAllowances(owner);
    expect(all.find((a) => a.userId === sales.userId)?.creditsUcr).toBe(3_000_000);
    expect(all.find((a) => a.userId === desk.userId)?.kind).toBe("none");
    await expect(M.listAllowances(sales)).rejects.toThrow(ForbiddenError);
  });

  it("stops Send when the campaign costs more than what is left, and lets it through when it fits", async () => {
    const c = await draft(sales, "Two numbers");
    ok(await M.addCampaignNumbers(sales, meta, { campaignId: c, numbers: ["0803 100 0001", "0803 100 0002"], consent: true }));
    // 2 numbers x 2 credits = 4 credits, and the allowance is 3.
    const r = await M.startCampaign(sales, meta, { campaignId: c });
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.error).toMatch(/allowance has 3 left this month/);
    ok(await M.setAllowance(owner, meta, { userId: sales.userId, kind: "monthly", credits: 5 }));
    ok(await M.startCampaign(sales, meta, { campaignId: c }));
    const [row] = await asOwner<{ started_by: string; allowance_ucr: string }>("select started_by::text, allowance_ucr::text from messaging.campaigns where id = $1", [c]);
    expect(row).toEqual({ started_by: sales.userId, allowance_ucr: "4000000" });
    // The running campaign holds back 4 of the 5, so another 2-credit campaign won't start.
    const a = await M.myAllowance(sales);
    expect([a.heldUcr, a.leftUcr]).toEqual([4_000_000, 1_000_000]);
    const c2 = await draft(sales, "One more");
    ok(await M.addCampaignNumbers(sales, meta, { campaignId: c2, numbers: ["0803 100 0003"], consent: true }));
    expect((await M.startCampaign(sales, meta, { campaignId: c2 })).ok).toBe(false);
  });

  it("stops Send for staff with no allowance, but never the owner", async () => {
    const c = await draft(desk, "Front desk reminder");
    ok(await M.addCampaignNumbers(desk, meta, { campaignId: c, numbers: ["0803 100 0004"], consent: true }));
    const r = await M.startCampaign(desk, meta, { campaignId: c });
    expect(r.ok ? "" : r.error).toMatch(/don't have an SMS allowance/);
    const o = await draft(owner, "Owner note");
    ok(await M.addCampaignNumbers(owner, meta, { campaignId: o, numbers: ["0803 100 0005"], consent: true }));
    expect((await M.startCampaign(owner, meta, { campaignId: o })).ok).toBe(true);
  });
});

describe("SMS allowances: enforced after Send too (security review, 20 Dec 2026)", () => {
  it("pauses what a lowered allowance no longer covers, and only the owner can resume it", async () => {
    const running = await asOwner<{ id: string }>("select id::text from messaging.campaigns where tenant_id = $1 and name = 'Two numbers'", [t]);
    const r = ok(await M.setAllowance(owner, meta, { userId: sales.userId, kind: "none" }) as M.Result<undefined>);
    expect(r).toBeUndefined();
    const [c] = await asOwner<{ status: string }>("select status from messaging.campaigns where id = $1", [running[0].id]);
    expect(c.status).toBe("paused");
    const again = await M.setCampaignState(sales, meta, { campaignId: running[0].id, action: "resume" });
    expect(again.ok ? "" : again.error).toMatch(/no SMS allowance now/);
    expect((await M.setCampaignState(owner, meta, { campaignId: running[0].id, action: "resume" })).ok).toBe(true);
    const [a] = await asOwner<{ metadata: { pausedCampaigns: number } }>(
      "select metadata from platform.audit_log where target_id = $1 and action = 'sms.allowance_set' order by at desc limit 1", [sales.userId]);
    expect(a.metadata.pausedCampaigns).toBe(1);
    ok(await M.setAllowance(owner, meta, { userId: sales.userId, kind: "monthly", credits: 5 }));
  });

  it("refuses numbers with no price yet for a limited allowance", async () => {
    ok(await M.setAllowance(owner, meta, { userId: research.userId, kind: "monthly", credits: 100 }));
    const c = await draft(research, "Kenya numbers");
    // No Kenyan price is published in this test, so the number can't be checked against the allowance.
    ok(await M.addCampaignNumbers(research, meta, { campaignId: c, numbers: ["+254712000111"], consent: true }));
    const r = await M.startCampaign(research, meta, { campaignId: c });
    expect(r.ok ? "" : r.error).toMatch(/no price yet/);
  });
});

describe("SMS reports", () => {
  let mk: string, sl: string;
  beforeAll(async () => {
    mk = (await asOwner<{ id: string }>("select id::text from messaging.campaigns where tenant_id = $1 and name = 'Member promo'", [t]))[0].id;
    sl = (await asOwner<{ id: string }>("select id::text from messaging.campaigns where tenant_id = $1 and name = 'Sales follow-up'", [t]))[0].id;
    for (const s of ["delivered", "delivered", "failed", "rejected"]) await message(t, mk, s, "safaricom");
    for (const s of ["delivered", "expired"]) await message(t, sl, s, "airtel");
    await message(t, null, "delivered", "safaricom", "smpp");
    await message(other, null, "delivered", "safaricom", "smpp");
  });

  it("gives each person only the messages they may see", async () => {
    const count = async (a: Actor) => (await M.smsReport(a)).totals.messages;
    expect(await count(owner)).toBe(7);
    expect(await count(mlead)).toBe(5);   // marketing's 4 + the SMPP message (the marketing lead manages SMS)
    expect(await count(member)).toBe(4);
    expect(await count(sales)).toBe(2);
    expect(await count(salesLead)).toBe(2);
    expect(await count(research)).toBe(0);
    expect(await count(otherOwner)).toBe(1);
  });

  it("counts every delivery status and each network's share", async () => {
    const r = await M.smsReport(owner);
    expect(Object.fromEntries(r.byStatus.map((s) => [s.status, s.messages]))).toEqual({ delivered: 4, failed: 1, rejected: 1, expired: 1 });
    expect(r.byNetwork).toEqual([{ network: "safaricom", messages: 5, delivered: 3 }, { network: "airtel", messages: 2, delivered: 1 }]);
    expect(r.totals.costUcr).toBe(14_000_000);
  });

  it("shows when each message was sent, collected, submitted and reported, and how it was sent", async () => {
    const r = await M.smsReport(owner, { door: "smpp" });
    expect(r.rows).toHaveLength(1);
    const x = r.rows[0];
    expect(x.door).toBe("smpp");
    expect(x.collectedAt).toBeInstanceOf(Date);
    expect(x.submittedAt).toBeInstanceOf(Date);
    expect(x.reportAt).toBeInstanceOf(Date);
    const s = await M.smsReport(member, { status: "rejected" });
    expect(s.rows.map((y) => [y.status, y.campaign])).toEqual([["rejected", "Member promo"]]);
  });

  it("pages the detailed list without repeating a message", async () => {
    const first = await M.smsReport(owner);
    expect(first.next).toBeNull();
    expect(new Set(first.rows.map((r) => r.id)).size).toBe(7);
  });

  it("downloads a spreadsheet only of what the person may see, and records the download", async () => {
    const csv = (await M.smsReportCsv(sales, {}, meta))!;
    const lines = csv.trim().split("\r\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('"Collected"');
    expect(csv).not.toContain("Member promo");
    const a = await asOwner("select 1 from platform.audit_log where actor_user_id = $1 and action = 'sms.report_exported'", [sales.userId]);
    expect(a).toHaveLength(1);
  });

  it("downloads Excel and a PDF summary too, the PDF with numbers masked (phase 4b, S-294)", async () => {
    const x = (await M.smsReportFile(owner, {}, "xlsx", meta))!;
    expect(x.name).toMatch(/\.xlsx$/);
    expect(Buffer.from(x.body.subarray(0, 2)).toString()).toBe("PK");
    const p = (await M.smsReportFile(owner, {}, "pdf", meta))!;
    const text = Buffer.from(p.body).toString("latin1");
    expect(text.startsWith("%PDF-")).toBe(true);
    expect(text).not.toContain("254712345678");
    expect(text).toContain("25471****678");
    const a = await asOwner<{ f: string }>("select metadata->>'format' f from platform.audit_log where actor_user_id = $1 and action = 'sms.report_exported' order by id", [owner.userId]);
    expect(a.map((r) => r.f)).toEqual(expect.arrayContaining(["xlsx", "pdf"]));
  });

  it("allows 10 downloads an hour per person", async () => {
    for (let i = 1; i < M.EXPORTS_PER_HOUR; i++) expect(await M.smsReportCsv(sales, {}, meta)).not.toBeNull();
    expect(await M.smsReportCsv(sales, {}, meta)).toBeNull();
    expect(await M.smsReportCsv(owner, {}, meta)).not.toBeNull();
  });

  it("gives the super admin counts and masked messages, never a text or a whole number", async () => {
    const r = await M.platformReport(admin, { tenant: t });
    expect(r.totals.messages).toBe(7);
    expect(r.rows.every((x) => x.toMasked === "2547123•••78")).toBe(true);
    expect(JSON.stringify(r)).not.toContain("254712345678");
    await expect(M.platformReport(owner)).rejects.toThrow(ForbiddenError);
    // The definer functions return nothing outside the platform's context.
    const none = await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) =>
      q.query("select * from messaging.platform_messages(now() - interval '1 day', now() + interval '1 hour', null, null, null, null, null, null, 50)"));
    expect(none.rowCount).toBe(0);
    void PLATFORM_ACTOR;
  });
});

describe("SMS replies follow the department of the message they answer", () => {
  it("hides a STOP to marketing's campaign from the front desk, and unmatched replies from staff", async () => {
    const [c] = await asOwner<{ id: string }>("select id::text from messaging.campaigns where tenant_id = $1 and name = 'Member promo'", [t]);
    await message(t, c.id, "delivered", "safaricom");
    const [m] = await asOwner<{ id: string }>("select id::text from messaging.messages where campaign_id = $1 order by id desc limit 1", [c.id]);
    const dd = () => [...crypto.getRandomValues(new Uint8Array(32))].map((x) => x.toString(16).padStart(2, "0")).join("");
    await asOwner(`insert into messaging.inbound_messages(tenant_id, to_number, msisdn, keyword, matched_by, reply_to, dedupe) values
      ($1, '33021', 254712345678, 'stop', 'number', $2, $3), ($1, '33021', 254712345679, 'stop', 'number', null, $4)`, [t, m.id, dd(), dd()]);
    const seen = async (a: Actor) => (await M.listReplies(a)).map((r) => r.from).sort();
    expect(await seen(owner)).toEqual(["254712345678", "254712345679"]);
    expect(await seen(member)).toEqual(["254712345678"]);
    expect(await seen(desk)).toEqual([]);
    expect(await seen(sales)).toEqual([]);
    const raw = await withTenant({ tenantId: t, userId: desk.userId, role: "front_desk" }, (q) => q.query("select id from messaging.inbound_messages"));
    expect(raw.rowCount).toBe(0);
  });
});
