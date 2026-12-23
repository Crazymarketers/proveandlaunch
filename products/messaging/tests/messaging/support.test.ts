import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { inflateRawSync } from "node:zlib";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { setMailTransport, type Mail } from "@/shared/mail/mailer";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { xlsx } from "@/shared/files/xlsx";
import { pdf, table } from "@/shared/files/pdf";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * BetaSMS spec, phase 4b (migration 0100): support conversations (who sees which, who writes on which side, limits),
 * scheduled report emails (a link only, only while the person may still download), and the Excel and PDF files.
 */

const meta = { ip: "203.0.113.98", userAgent: "vitest support" };
const SMS = { prove: false, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);

let t: string, other: string, owner: Actor, lead: Actor, member: Actor, member2: Actor, otherOwner: Actor, admin: Actor, sales: Actor;
const person = async (tenant: string, role: Actor["role"]): Promise<Actor> => ({ userId: await makeUser(tenant, role), tenantId: tenant, role, products: SMS });

beforeAll(async () => {
  t = await makeTenant("Support Ltd"); other = await makeTenant("Other Support Ltd");
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, other], JSON.stringify(SMS)]);
  owner = await person(t, "owner"); lead = await person(t, "marketing_lead"); member = await person(t, "marketing_member");
  member2 = await person(t, "marketing_member"); otherOwner = await person(other, "owner"); sales = await person(t, "sales");
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
});
afterAll(() => setMailTransport(null));

describe("support conversations: who sees and writes", () => {
  let id: string;
  it("lets a member open one that the managers see, but not another member or another business", async () => {
    id = ok(await M.openTicket(member, meta, { topic: "delivery", subject: "Texts to MTN stuck", body: "Since 9am nothing delivers." })).id;
    expect((await M.myTickets(member)).map((x) => x.id)).toContain(id);
    expect((await M.myTickets(owner)).map((x) => x.id)).toContain(id);
    expect((await M.myTickets(lead)).map((x) => x.id)).toContain(id);
    expect((await M.myTickets(member2)).map((x) => x.id)).not.toContain(id);
    expect(await M.getTicket(member2, id)).toBeNull();
    expect(await M.getTicket(otherOwner, id)).toBeNull();
    expect((await M.replyTicket(otherOwner, meta, { id, body: "hi" })).ok).toBe(false);
    expect(await M.consoleTicket(admin, id)).not.toBeNull();
  });

  it("refuses a business writing as the platform or under another name, and staff opening one for a business", async () => {
    await expect(withTenant({ tenantId: t, userId: member.userId, role: "marketing_member" }, (q) =>
      q.query("insert into messaging.support_messages(ticket_id, tenant_id, from_platform, author_id, body) values ($1,$2,true,$3,'fake staff')", [id, t, member.userId]))).rejects.toThrow();
    await expect(withTenant({ tenantId: t, userId: member.userId, role: "marketing_member" }, (q) =>
      q.query("insert into messaging.support_messages(ticket_id, tenant_id, from_platform, author_id, body) values ($1,$2,false,$3,'as owner')", [id, t, owner.userId]))).rejects.toThrow();
    await expect(withTenant({ tenantId: other, userId: otherOwner.userId, role: "owner" }, (q) =>
      q.query("insert into messaging.support_messages(ticket_id, tenant_id, from_platform, author_id, body) values ($1,$2,false,$3,'cross')", [id, other, otherOwner.userId]))).rejects.toThrow();
    await expect(withPlatform({ userId: admin.userId }, (q) =>
      q.query("insert into messaging.support_tickets(tenant_id, opened_by, topic, subject) values ($1,$2,'other','staff made')", [t, admin.userId]))).rejects.toThrow();
  });

  it("needs sms.send on the business side and platform.sms.manage in the console", async () => {
    await expect(M.consoleTickets(owner)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(M.answerTicket(owner, meta, { id, body: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    const noSms = { ...member, products: { ...SMS, sms: false } };
    await expect(M.myTickets(noSms)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("puts our answer in the conversation as Support and a notice in the opener's list", async () => {
    ok(await M.answerTicket(admin, meta, { id, body: "Fixed: a route was down." }));
    const seen = await M.getTicket(member, id);
    expect(seen!.status).toBe("answered");
    expect(seen!.messages.at(-1)).toMatchObject({ fromUs: true, author: "Support", body: "Fixed: a route was down." });
    expect((await M.myNotices(member)).notices.map((n) => n.kind)).toContain("support_reply");
    expect((await M.myNotices(owner)).notices.map((n) => n.kind)).not.toContain("support_reply");
    // The console names the staff member; the business never does.
    expect((await M.consoleTicket(admin, id))!.messages.at(-1)!.author).not.toBe("Support");
    expect((await db("select 1 from platform.audit_log where action = 'sms.support_answered' and target_id = $1", [id])).length).toBe(1);
  });

  it("keeps the conversation in the order it was written past the ninth message (S-332)", async () => {
    // Ids that cross a digit (9 to 10, 99 to 100) sorted as text would put a later message first.
    await asOwner(`insert into messaging.support_messages(ticket_id, tenant_id, from_platform, author_id, body)
      select $1, $2, false, $3, 'Filler ' || g from generate_series(1, 12) g`, [id, t, member.userId]);
    ok(await M.answerTicket(admin, meta, { id, body: "Last word from us." }));
    const ids = (await M.getTicket(member, id))!.messages.map((m) => Number(m.id));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect((await M.getTicket(member, id))!.messages.at(-1)!.body).toBe("Last word from us.");
  });

  it("opens it again when the business writes, and stops writing once closed", async () => {
    ok(await M.replyTicket(member, meta, { id, body: "Thanks, all good now." }));
    expect((await M.getTicket(member, id))!.status).toBe("open");
    ok(await M.closeTicket(owner, meta, { id }));
    const r = await M.replyTicket(member, meta, { id, body: "one more" });
    expect(r.ok).toBe(false);
    // The database refuses it too, not only the app.
    await expect(withTenant({ tenantId: t, userId: member.userId, role: "marketing_member" }, (q) =>
      q.query("insert into messaging.support_messages(ticket_id, tenant_id, from_platform, author_id, body) values ($1,$2,false,$3,'late')", [id, t, member.userId]))).rejects.toThrow();
  });

  it("lets a business only reopen or close its conversation, never fake our answer or its times (S-291)", async () => {
    const x = ok(await M.openTicket(lead, meta, { topic: "billing", subject: "Guard test", body: "?" })).id;
    const asLead = <T>(sql: string, a: unknown[]) => withTenant({ tenantId: t, userId: lead.userId, role: "marketing_lead" }, (q) => q.query(sql, a)) as Promise<T>;
    await expect(asLead("update messaging.support_tickets set status = 'answered' where id = $1", [x])).rejects.toThrow();
    await asLead("update messaging.support_tickets set updated_at = '2099-01-01' where id = $1", [x]);
    expect((await db<{ y: number }>("select extract(year from updated_at)::int y from messaging.support_tickets where id = $1", [x]))[0].y).toBeLessThan(2099);
    ok(await M.closeTicket(lead, meta, { id: x }));
    await expect(asLead("update messaging.support_tickets set status = 'open' where id = $1", [x])).rejects.toThrow();
    // Staff opening it is audited.
    await M.consoleTicket(admin, x, meta);
    expect((await db("select 1 from platform.audit_log where action = 'sms.support_viewed' and target_id = $1", [x])).length).toBe(1);
  });

  it("refuses a campaign the person can't see and keeps a business to 10 open conversations", async () => {
    const r = await M.openTicket(owner, meta, { topic: "complaint", subject: "Wrong charge", campaignId: "00000000-0000-4000-8000-000000000001", body: "x" });
    expect(r.ok).toBe(false);
    const b = await makeTenant("Busy Support Ltd");
    await asOwner("update identity.tenants set products = $2 where id = $1", [b, JSON.stringify(SMS)]);
    const people = await Promise.all([0, 1].map(() => person(b, "owner")));
    for (let i = 0; i < M.SUPPORT_OPEN_MAX; i++) ok(await M.openTicket(people[i % 2], meta, { topic: "other", subject: `Question ${i}`, body: "?" }));
    const over = await M.openTicket(people[0], meta, { topic: "other", subject: "One more", body: "?" });
    expect(over.ok).toBe(false);
  });
});

describe("scheduled reports", () => {
  it("works out the next time in Lagos (UTC+1): daily, Mondays, the 1st", () => {
    const at = new Date("2026-12-21T16:30:00Z"); // Monday 17:30 Lagos
    expect(M.nextReportAt("day", 17, at).toISOString()).toBe("2026-12-22T16:00:00.000Z");
    expect(M.nextReportAt("day", 18, at).toISOString()).toBe("2026-12-21T17:00:00.000Z");
    expect(M.nextReportAt("week", 8, at).toISOString()).toBe("2026-12-28T07:00:00.000Z");
    expect(M.nextReportAt("month", 8, at).toISOString()).toBe("2027-01-01T07:00:00.000Z");
    expect(M.reportWindow("week", new Date("2026-12-28T07:00:00Z"))).toEqual({ from: "2026-12-21", to: "2026-12-27" });
    expect(M.reportWindow("month", new Date("2027-01-01T07:00:00Z"))).toEqual({ from: "2026-12-01", to: "2026-12-31" });
  });

  it("keeps each person's schedules to themselves and caps them at 5", async () => {
    const s = ok(await M.saveSchedule(member, meta, { every: "day", hour: 17, format: "xlsx" })).id;
    expect((await M.mySchedules(member)).map((x) => x.id)).toEqual([s]);
    expect((await M.mySchedules(owner)).map((x) => x.id)).not.toContain(s);
    expect((await M.deleteSchedule(owner, meta, { id: s })).ok).toBe(false);
    for (let i = 0; i < 4; i++) ok(await M.saveSchedule(member, meta, { every: "week", hour: i, format: "csv" }));
    expect((await M.saveSchedule(member, meta, { every: "month", hour: 9, format: "pdf" })).ok).toBe(false);
    for (const x of await M.mySchedules(member)) ok(await M.deleteSchedule(member, meta, { id: x.id }));
  });

  it("refuses the job function to anyone but the scheduled job", async () => {
    await expect(withPlatform({ userId: admin.userId }, (q) => q.query("select * from messaging.claim_report_schedules(10)"))).rejects.toThrow(/scheduled job/);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("select * from messaging.claim_report_schedules(10)"))).rejects.toThrow();
  });

  it("emails a link (no figures) once when due, skips someone who lost SMS sending, and moves both on", async () => {
    const mails: Mail[] = [];
    setMailTransport(async (m) => { mails.push(m); });
    const due = ok(await M.saveSchedule(lead, meta, { every: "day", hour: 17, format: "pdf" })).id;
    const gone = ok(await M.saveSchedule(sales, meta, { every: "day", hour: 17, format: "csv" })).id;
    await asOwner("update messaging.report_schedules set next_at = now() - interval '1 minute' where id = any($1)", [[due, gone]]);
    // The owner switches SMS off for the salesperson.
    await asOwner("update identity.users set services = '{}'::text[] where id = $1", [sales.userId]);
    const r = await M.sendDueReports();
    expect(r.sent).toBeGreaterThanOrEqual(1);
    const mine = mails.filter((m) => m.key.startsWith(`sms-report:${due}:`));
    expect(mine).toHaveLength(1);
    expect(mine[0].template).toBe("sms_report_ready");
    expect(mine[0].text).toMatch(/\/sms\/reports\/export\?format=pdf&from=\d{4}-\d{2}-\d{2}&to=/);
    expect(mails.some((m) => m.key.startsWith(`sms-report:${gone}:`))).toBe(false);
    const rows = await asOwner<{ id: string; next_at: Date; last_sent_at: Date | null }>("select id::text, next_at, last_sent_at from messaging.report_schedules where id = any($1)", [[due, gone]]);
    for (const x of rows) expect(x.next_at.getTime()).toBeGreaterThan(Date.now());
    expect(rows.find((x) => x.id === due)!.last_sent_at).not.toBeNull();
    expect(rows.find((x) => x.id === gone)!.last_sent_at).toBeNull();
    // One failed email doesn't hold up the others, and is tried again later with the same key (S-290).
    const a = ok(await M.saveSchedule(owner, meta, { every: "day", hour: 9, format: "csv" })).id;
    const b = ok(await M.saveSchedule(lead, meta, { every: "day", hour: 9, format: "xlsx" })).id;
    await asOwner("update messaging.report_schedules set next_at = now() - interval '1 minute' where id = any($1)", [[a, b]]);
    setMailTransport(async (m) => { if (m.key.startsWith(`sms-report:${a}:`)) throw new Error("provider down"); mails.push(m); });
    const r2 = await M.sendDueReports();
    expect(r2.failed).toBe(1);
    expect(mails.some((m) => m.key.startsWith(`sms-report:${b}:`))).toBe(true);
    const [left] = await asOwner<{ claimed: boolean; due: boolean }>("select claimed_until > now() claimed, next_at <= now() due from messaging.report_schedules where id = $1", [a]);
    expect(left).toEqual({ claimed: true, due: true });
    setMailTransport(async (m) => { mails.push(m); });
    // A second run sends nothing more.
    await M.sendDueReports();
    expect(mails.filter((m) => m.key.startsWith(`sms-report:${due}:`))).toHaveLength(1);
  });
});

describe("report files", () => {
  it("writes an Excel file that unzips to a sheet with text cells kept as text", async () => {
    const f = await xlsx("SMS report", ["To", "Parts"], [["2348031234567", 2], ["<&\"x\">", 1]]);
    expect(Buffer.from(f.subarray(0, 2)).toString()).toBe("PK");
    // Find the sheet entry and inflate it.
    const buf = Buffer.from(f);
    const at = buf.indexOf("xl/worksheets/sheet1.xml");
    expect(at).toBeGreaterThan(0);
    const hdr = at - 30;
    const size = buf.readUInt32LE(hdr + 18), nameLen = buf.readUInt16LE(hdr + 26), extra = buf.readUInt16LE(hdr + 28);
    const xml = inflateRawSync(buf.subarray(hdr + 30 + nameLen + extra, hdr + 30 + nameLen + extra + size)).toString();
    expect(xml).toContain(">2348031234567</t>");
    expect(xml).toContain("&lt;&amp;&quot;x&quot;&gt;");
    expect(xml).toMatch(/<v>2<\/v>/);
  });

  it("cuts a long cell before escaping, so the sheet stays valid (S-295)", async () => {
    const f = Buffer.from(await xlsx("S", ["A"], [["&".repeat(40000)]]));
    const at = f.indexOf("xl/worksheets/sheet1.xml") - 30;
    const xml = inflateRawSync(f.subarray(at + 30 + f.readUInt16LE(at + 26) + f.readUInt16LE(at + 28), at + 30 + f.readUInt16LE(at + 26) + f.readUInt16LE(at + 28) + f.readUInt32LE(at + 18))).toString();
    expect(xml).toMatch(/(&amp;)+<\/t>/);
    expect((xml.match(/&amp;/g) ?? []).length).toBe(32767);
  });

  it("writes a PDF that starts and ends like one", () => {
    const f = pdf([{ text: "SMS report", heading: true }, ...table(["A", "B"], [["1", "2"]])], "footer");
    const s = Buffer.from(f).toString("latin1");
    expect(s.startsWith("%PDF-1.")).toBe(true);
    expect(s.trimEnd().endsWith("%%EOF")).toBe(true);
    expect(s).toContain("SMS report");
  });
});

describe("support topics and the installable app", () => {
  it("keeps the browser's topic words equal to the module's", async () => {
    const { SUPPORT_TOPIC_WORDS } = await import("@/app/sms/support/topics");
    expect(SUPPORT_TOPIC_WORDS).toEqual(M.TOPIC_WORDS);
  });

  it("has a manifest with no business data, in the design colours, with installable icons", async () => {
    const m = (await import("@/app/manifest")).default();
    expect(m.theme_color).toBe("#111111");
    expect(m.start_url).toBe("/");
    expect(m.icons!.map((i) => i.sizes)).toEqual(expect.arrayContaining(["192x192", "512x512"]));
    const { pathProducts } = await import("@/platform/identity/entitlements");
    expect(pathProducts("/manifest.webmanifest")).toBeNull();
    expect(pathProducts("/icons/icon-192.png")).toBeNull();
  });
});
