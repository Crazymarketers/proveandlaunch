import { describe, it, expect, beforeAll } from "vitest";
import * as M from "@/products/messaging/messaging";
import { checkNumbers, splitByNetwork } from "@/products/messaging/messaging/numbers";
import { decryptSmsText } from "@/products/messaging/messaging/text";
import { warnHits, wordTokens } from "@/products/messaging/messaging/word-match";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { recordOptOut } from "@/platform/privacy";
import { withPlatform, withSystem, withTenant, SYSTEM_USER_ID } from "@/shared/db/tenant";
import { asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * BetaSMS spec, Phase 1: the address book, the free number tools, warning words in red and repeating campaigns.
 * Isolation and permission tests come first: another business never sees a group or a number, a salesperson never
 * sees marketing's groups, staff read nothing without a support session, and the super admin can't use a business's
 * address book actions. Then the behaviour: clean-up, repeats and splits counted; a group sent to a campaign leaves
 * out opted-out people; deleted groups come back within 30 days and are purged after; only warn words reach a business;
 * a repeating campaign makes its next send a day ahead in the sender's own session.
 */

const meta = { ip: "203.0.113.91", userAgent: "vitest address book" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
let t: string, other: string;
let owner: Actor, mlead: Actor, member: Actor, sales: Actor, otherOwner: Actor, admin: Actor;
const person = async (tenant: string, role: Actor["role"]): Promise<Actor> => ({ userId: await makeUser(tenant, role), tenantId: tenant, role, products: SMS });

beforeAll(async () => {
  process.env.SMS_TEXT_KEY = Buffer.alloc(32, 5).toString("base64");
  t = await makeTenant(); other = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, other], JSON.stringify(SMS)]);
  owner = await person(t, "owner"); mlead = await person(t, "marketing_lead"); member = await person(t, "marketing_member");
  sales = await person(t, "sales"); otherOwner = await person(other, "owner");
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  await asOwner("insert into messaging.sender_ids(tenant_id, sender, country, status) values ($1, 'BookNG', 'NG', 'approved')", [t]);
  await asOwner("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values ($1, 'NG', '*', '*', 2000000)", [t]);
  await asOwner("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 1000, 'test top-up', 'purchase', null)", [t]);
});

describe("number tools (free, in the browser and on the server)", () => {
  it("cleans numbers, removes repeats after clean-up and counts each network", () => {
    const r = checkNumbers(["08031234567", "+2348031234567", "0802 123 4567", "07051234567", "12", "not a number", "+447700900123"]);
    expect(r.valid).toEqual(["2348031234567", "2348021234567", "2347051234567", "447700900123"]);
    expect(r.duplicates).toBe(1);
    expect(r.invalid).toBe(2);
    expect(r.perNetwork).toEqual({ mtn: 1, airtel: 1, glo: 1, other: 1 });
  });
  it("splits numbers by network in upload order", () => {
    const s = splitByNetwork(["2348031234567", "2348021234567", "2348061234567"]);
    expect(s.get("mtn")).toEqual(["2348031234567", "2348061234567"]);
    expect(s.get("airtel")).toEqual(["2348021234567"]);
  });
});

describe("address book: isolation and permissions first", () => {
  let mine: string, salesGroup: string;
  beforeAll(async () => {
    mine = ok(await M.createContactGroup(member, meta, { name: "Lagos customers", consentSource: "Signed up at our shop" })).id;
    ok(await M.addGroupNumbers(member, meta, { groupId: mine, numbers: ["08031234567", "08021234567"], consent: true, consentHow: "web_form" }));
    salesGroup = ok(await M.createContactGroup(sales, meta, { name: "Sales leads", consentSource: "Asked for a call back" })).id;
  });

  it("keeps department and maker from the session", async () => {
    const rows = await asOwner<{ department: string; created_by: string }>("select department, created_by::text from messaging.contact_groups where id = $1", [mine]);
    expect(rows[0]).toEqual({ department: "marketing", created_by: member.userId });
    // A forged department or maker written straight in is replaced by the session's.
    await withTenant({ tenantId: t, userId: sales.userId, role: "sales" }, (q) => q.query(
      "insert into messaging.contact_groups(tenant_id, name, consent_source) values ($1, 'Forged', 'shop')", [t]));
    const f = await asOwner<{ department: string; created_by: string }>("select department, created_by::text from messaging.contact_groups where name = 'Forged' and tenant_id = $1", [t]);
    expect(f[0]).toEqual({ department: "sales", created_by: sales.userId });
  });

  it("shows a member their own groups, a lead their department's, the owner all, and another business none", async () => {
    const names = async (a: Actor) => (await M.listContactGroups(a)).map((g) => g.name).sort();
    expect(await names(member)).toEqual(["Lagos customers"]);
    expect(await names(mlead)).toEqual(["Lagos customers"]);
    expect(await names(sales)).toEqual(["Forged", "Sales leads"]);
    expect(await names(owner)).toEqual(["Forged", "Lagos customers", "Sales leads"]);
    expect(await names(otherOwner)).toEqual([]);
  });

  it("never lets another business or another department add to a group", async () => {
    expect((await M.addGroupNumbers(otherOwner, meta, { groupId: mine, numbers: ["08031111111"], consent: true, consentHow: "web_form" })).ok).toBe(false);
    expect((await M.addGroupNumbers(sales, meta, { groupId: mine, numbers: ["08031111111"], consent: true, consentHow: "web_form" })).ok).toBe(false);
    expect((await M.addGroupNumbers(member, meta, { groupId: salesGroup, numbers: ["08031111111"], consent: true, consentHow: "web_form" })).ok).toBe(false);
    const n = await asOwner<{ n: number }>("select count(*)::int n from messaging.contacts where group_id = $1", [mine]);
    expect(n[0].n).toBe(2);
    // Straight into the table, as the other business: refused by row-level security.
    await expect(withTenant({ tenantId: other, userId: otherOwner.userId, role: "owner" }, (q) => q.query(
      "insert into messaging.contacts(group_id, tenant_id, msisdn, network) values ($1, $2, 2348039999999, 'mtn')", [mine, other]))).rejects.toThrow();
  });

  it("keeps numbers from staff without a support session, and from the super admin's business actions", async () => {
    const seen = await withPlatform({ userId: admin.userId }, (q) => q.query("select 1 from messaging.contacts where group_id = $1", [mine]));
    expect(seen.rowCount).toBe(0);
    await expect(M.listContactGroups(admin)).rejects.toThrow(ForbiddenError);
    await expect(M.createContactGroup(admin, meta, { name: "x", consentSource: "shop" })).rejects.toThrow(ForbiddenError);
  });

  it("asks for consent before numbers are saved, and says where it came from", async () => {
    const r = await M.addGroupNumbers(member, meta, { groupId: mine, numbers: ["08051234567"] });
    expect(r.ok).toBe(false);
    expect((await M.createContactGroup(member, meta, { name: "No consent", consentSource: "" })).ok).toBe(false);
  });
});

describe("address book: saving, splitting, sending", () => {
  let g: string;
  beforeAll(async () => {
    g = ok(await M.createContactGroup(owner, meta, { name: "Everyone", consentSource: "Customers who opted in at checkout" })).id;
  });

  it("cleans, counts repeats and invalid entries, and records each number's network", async () => {
    const r = ok(await M.addGroupNumbers(owner, meta, { groupId: g, numbers: ["08031234567", "+2348031234567", "07051234567", "0802 123 4567", "bad"], consent: true, consentHow: "web_form", names: { "08031234567": "Ada" } }));
    expect(r).toMatchObject({ added: 3, invalid: 1, repeated: 1, total: 3 });
    const again = ok(await M.addGroupNumbers(owner, meta, { groupId: g, numbers: ["08031234567", "08091234567"], consent: true, consentHow: "web_form" }));
    expect(again).toMatchObject({ added: 1, repeated: 1, total: 4 });
    const list = await M.listContactGroups(owner);
    const mineG = list.find((x) => x.id === g)!;
    expect(mineG.size).toBe(4);
    expect(mineG.networks).toEqual({ mtn: 1, airtel: 1, glo: 1, "9mobile": 1 });
    const rows = await asOwner<{ name: string | null }>("select name from messaging.contacts where group_id = $1 and msisdn = 2348031234567", [g]);
    expect(rows[0].name).toBe("Ada");
    const audit = await asOwner<{ n: number }>("select count(*)::int n from platform.audit_log where action = 'sms.contacts_added' and target_id = $1", [g]);
    expect(audit[0].n).toBe(2);
  });

  it("splits a group into one group per network (free)", async () => {
    const made = ok(await M.splitContactGroup(owner, meta, { groupId: g }));
    expect(made.groups.map((x) => [x.network, x.size]).sort()).toEqual([["9mobile", 1], ["airtel", 1], ["glo", 1], ["mtn", 1]]);
    const names = (await M.listContactGroups(owner)).map((x) => x.name);
    expect(names).toContain("Everyone · MTN");
  });

  it("removes single numbers and keeps the size right", async () => {
    const r = ok(await M.removeGroupNumbers(owner, meta, { groupId: g, numbers: ["08091234567"] }));
    expect(r.removed).toBe(1);
    expect((await M.listContactGroups(owner)).find((x) => x.id === g)!.size).toBe(3);
  });

  it("adds groups to a campaign, leaving out people who opted out", async () => {
    await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => recordOptOut(q, { phone: "+2347051234567", note: "STOP" }));
    const c = ok(await M.createCampaign(owner, meta, { name: "From book", sender: "BookNG", class: "marketing", text: "Hello" })).campaign.id;
    const r = ok(await M.addGroupsToCampaign(owner, meta, { campaignId: c, groupIds: [g], consent: true }));
    expect(r).toMatchObject({ added: 2, optedOut: 1 });
    const n = await asOwner<{ n: number }>("select count(*)::int n from messaging.campaign_recipients where campaign_id = $1", [c]);
    expect(n[0].n).toBe(2);
    // A group the person can't see adds nothing.
    const s = ok(await M.createContactGroup(sales, meta, { name: "Sales only", consentSource: "Asked for a call" })).id;
    ok(await M.addGroupNumbers(sales, meta, { groupId: s, numbers: ["08161234567"], consent: true, consentHow: "web_form" }));
    const c2 = ok(await M.createCampaign(member, meta, { name: "Member", sender: "BookNG", class: "marketing", text: "Hi" })).campaign.id;
    expect((await M.addGroupsToCampaign(member, meta, { campaignId: c2, groupIds: [s], consent: true })).ok).toBe(false);
  });

  it("deletes a group softly, brings it back, and purges it 30 days after deletion", async () => {
    const d = ok(await M.createContactGroup(owner, meta, { name: "Old list", consentSource: "Event sign-up sheet" })).id;
    ok(await M.addGroupNumbers(owner, meta, { groupId: d, numbers: ["08031234567"], consent: true, consentHow: "web_form" }));
    ok(await M.deleteContactGroup(owner, meta, { groupId: d }));
    expect((await M.listContactGroups(owner)).some((x) => x.id === d)).toBe(false);
    expect((await M.listDeletedContactGroups(owner)).some((x) => x.id === d)).toBe(true);
    ok(await M.restoreContactGroup(owner, meta, { groupId: d }));
    expect((await M.listContactGroups(owner)).some((x) => x.id === d)).toBe(true);
    ok(await M.deleteContactGroup(owner, meta, { groupId: d }));
    await asOwner("update messaging.contact_groups set deleted_at = now() - interval '31 days' where id = $1", [d]);
    // Only the scheduled job may purge.
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("select messaging.purge_deleted_groups()"))).rejects.toThrow();
    expect(await M.purgeDeletedContactGroups()).toBeGreaterThanOrEqual(1);
    expect((await asOwner("select 1 from messaging.contacts where group_id = $1", [d])).length).toBe(0);
  });
});

describe("warning words in red", () => {
  beforeAll(async () => {
    await asOwner(`insert into messaging.content_rules(applies_to, pattern, action, reason) values
      ('text', 'free money', 'warn', 'Networks often filter this phrase'),
      ('text', 'jackpotz', 'spam', 'Spam'), ('text', 'scamword', 'block', 'Blocked')
      on conflict do nothing`);
  });
  it("gives a business only the warn words, never spam, block or hold", async () => {
    const words = await M.myWarnWords(member);
    expect(words.map((w) => w.pattern)).toContain("free money");
    expect(words.map((w) => w.pattern)).not.toContain("jackpotz");
    expect(words.map((w) => w.pattern)).not.toContain("scamword");
    await expect(M.myWarnWords(admin)).rejects.toThrow(ForbiddenError);
  });
  it("matches look-alike spellings the way the gateway does", () => {
    expect(wordTokens("F.R.E.E m0ney!")).toEqual(["free", "money"]);
    const words = [{ pattern: "free money", reason: "r", appliesTo: "text" as const, country: null, network: null }];
    expect(warnHits("Get FR33 m0ney now", "Shop", words).length).toBe(1);
    expect(warnHits("Free shipping on money orders", "Shop", words).length).toBe(0);
  });
});

describe("money and units", () => {
  it("tells a business what a credit is worth, when the platform has published it", async () => {
    await asOwner("insert into messaging.credit_value(currency, minor_per_credit) values ('NGN', 400) on conflict (id) do update set currency = 'NGN', minor_per_credit = 400");
    expect(await M.myCreditValue(member)).toEqual({ currency: "NGN", minorPerCredit: 400 });
  });
});

describe("repeating campaigns", () => {
  it("plans the repeats at Send and makes each next send a day ahead, in the sender's session", async () => {
    const c = ok(await M.createCampaign(owner, meta, { name: "Weekly promo", sender: "BookNG", class: "marketing", text: "Weekly deals" })).campaign.id;
    ok(await M.addCampaignNumbers(owner, meta, { campaignId: c, numbers: ["08031234567", "08021234567"], consent: true }));
    const start = new Date(Date.now() + 3_600_000);
    ok(await M.startCampaign(owner, meta, { campaignId: c, startAt: start, repeat: { every: "day", times: 3 } }));
    const root = await asOwner<{ repeat_every: string; repeat_total: number; repeat_made: number; next: Date }>(
      "select repeat_every, repeat_total, repeat_made, repeat_next_at next from messaging.campaigns where id = $1", [c]);
    expect(root[0]).toMatchObject({ repeat_every: "day", repeat_total: 3, repeat_made: 1 });
    expect(Math.abs(root[0].next.getTime() - (start.getTime() + 86_400_000))).toBeLessThan(2000);

    // Not made while the next send is more than a day away.
    await M.releaseRepeats();
    expect((await asOwner("select 1 from messaging.campaigns where repeat_of = $1", [c])).length).toBe(0);
    // A day later (time moved on by bringing the due time closer): the job makes the second send.
    await asOwner("update messaging.campaigns set repeat_next_at = now() + interval '2 hours' where id = $1", [c]);
    expect((await M.releaseRepeats()).made).toBeGreaterThanOrEqual(1);
    const copies = await asOwner<{ id: string; repeat_no: number; status: string; recipients: number; started_by: string; name: string; start_at: Date }>(
      "select id::text, repeat_no, status, recipients, started_by::text, name, start_at from messaging.campaigns where repeat_of = $1 order by repeat_no", [c]);
    expect(copies.length).toBe(1);
    expect(copies[0]).toMatchObject({ repeat_no: 2, status: "running", recipients: 2, started_by: owner.userId, name: "Weekly promo (2 of 3)" });
    // Due again a day after the first send's own start, not a day after the copy.
    const nx = await asOwner<{ n: Date }>("select repeat_next_at n from messaging.campaigns where id = $1", [c]);
    expect(Math.abs(nx[0].n.getTime() - (start.getTime() + 2 * 86_400_000))).toBeLessThan(2000);
    // The copy's text reads back the same.
    const enc = await asOwner<{ text_enc: string }>("select text_enc from messaging.campaigns where id = $1", [copies[0].id]);
    expect(decryptSmsText(t, `campaign:${copies[0].id}`, enc[0].text_enc)).toBe("Weekly deals");
    expect((await M.getCampaign(owner, c))).toMatchObject({ repeatEvery: "day", repeatTotal: 3, repeatMade: 2 });
    // Not again until the next one is due.
    await M.releaseRepeats();
    expect((await asOwner("select 1 from messaging.campaigns where repeat_of = $1", [c])).length).toBe(1);
    // Stopping the series ends it; copies already made carry on unless stopped too.
    ok(await M.stopRepeats(owner, meta, { campaignId: c }));
    expect((await asOwner<{ n: Date | null }>("select repeat_next_at n from messaging.campaigns where id = $1", [c]))[0].n).toBeNull();
  });

  it("checks the sender's allowance again for each repeat and ends the series when it no longer fits", async () => {
    const m2 = await person(t, "marketing_member");
    await asOwner("insert into messaging.sms_allowances(tenant_id, user_id, kind, credits_ucr, set_by) values ($1, $2, 'total', 10000000, $3)", [t, m2.userId, owner.userId]);
    const c = ok(await M.createCampaign(m2, meta, { name: "Tight", sender: "BookNG", class: "marketing", text: "Hi" })).campaign.id;
    ok(await M.addCampaignNumbers(m2, meta, { campaignId: c, numbers: ["08031234567"], consent: true }));
    ok(await M.startCampaign(m2, meta, { campaignId: c, startAt: new Date(Date.now() + 60_000), repeat: { every: "day", times: 2 } }));
    await asOwner("update messaging.sms_allowances set kind = 'none' where user_id = $1", [m2.userId]);
    await asOwner("update messaging.campaigns set repeat_next_at = now() + interval '2 hours' where id = $1", [c]);
    await M.releaseRepeats();
    expect((await asOwner("select 1 from messaging.campaigns where repeat_of = $1", [c])).length).toBe(0);
    expect((await asOwner<{ n: Date | null }>("select repeat_next_at n from messaging.campaigns where id = $1", [c]))[0].n).toBeNull();
  });

  it("ends the series when the first send is paused, so no copy gets round a pause (S-241)", async () => {
    const c = ok(await M.createCampaign(owner, meta, { name: "Paused series", sender: "BookNG", class: "marketing", text: "Hi" })).campaign.id;
    ok(await M.addCampaignNumbers(owner, meta, { campaignId: c, numbers: ["08031234567"], consent: true }));
    ok(await M.startCampaign(owner, meta, { campaignId: c, startAt: new Date(Date.now() + 60_000), repeat: { every: "week", times: 3 } }));
    ok(await M.setCampaignState(owner, meta, { campaignId: c, action: "pause" }));
    await asOwner("update messaging.campaigns set repeat_next_at = now() + interval '2 hours' where id = $1", [c]);
    await M.releaseRepeats();
    expect((await asOwner("select 1 from messaging.campaigns where repeat_of = $1", [c])).length).toBe(0);
    expect((await asOwner<{ n: Date | null }>("select repeat_next_at n from messaging.campaigns where id = $1", [c]))[0].n).toBeNull();
    const why = await asOwner<{ m: { reason: string; by: string } }>("select metadata m from platform.audit_log where action = 'sms.campaign_repeat_ended' and target_id = $1", [c]);
    expect(why[0].m).toMatchObject({ reason: "first_send_paused", by: "scheduled_job" });
  });

  it("keeps a series within about three months (S-242)", async () => {
    const c = ok(await M.createCampaign(owner, meta, { name: "Too long", sender: "BookNG", class: "marketing", text: "Hi" })).campaign.id;
    ok(await M.addCampaignNumbers(owner, meta, { campaignId: c, numbers: ["08031234567"], consent: true }));
    const r = await M.startCampaign(owner, meta, { campaignId: c, repeat: { every: "week", times: 15 } });
    expect(r).toMatchObject({ ok: false, field: "repeat" });
    // Refused as a whole: the draft didn't start.
    expect((await asOwner<{ status: string }>("select status from messaging.campaigns where id = $1", [c]))[0].status).toBe("draft");
  });

  it("lets a first send be deleted without breaking its copies (S-246)", async () => {
    const [root] = await asOwner<{ id: string }>("select id::text from messaging.campaigns where name = 'Weekly promo' and tenant_id = $1", [t]);
    await asOwner("delete from messaging.campaign_recipients where campaign_id = $1", [root.id]);
    await asOwner("delete from messaging.campaigns where id = $1", [root.id]);
    const copies = await asOwner<{ repeat_of: string | null; repeat_no: number }>("select repeat_of, repeat_no from messaging.campaigns where name = 'Weekly promo (2 of 3)' and tenant_id = $1", [t]);
    expect(copies[0]).toEqual({ repeat_of: null, repeat_no: 2 });
  });

  it("only lets the scheduled job read due repeats", async () => {
    await expect(withSystem(t, (q) => q.query("select * from messaging.repeats_due(interval '1 day')"))).rejects.toThrow();
    await expect(withPlatform({ userId: admin.userId }, (q) => q.query("select * from messaging.repeats_due(interval '1 day')"))).rejects.toThrow();
    const r = await withPlatform({ userId: SYSTEM_USER_ID }, (q) => q.query("select * from messaging.repeats_due(interval '1 day')"));
    expect(r.rowCount).toBeGreaterThanOrEqual(0);
  });
});
