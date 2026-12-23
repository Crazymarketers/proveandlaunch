/**
 * SMS support conversations and scheduled reports (BetaSMS spec phase 4b, migration 0100).
 *
 * The spec asks for "chat with support" and a way to complain, and for a daily report at close of work by link or email.
 *
 *  - Support: a business member opens a conversation (delivery, billing, a sender ID, their account, a complaint or
 *    anything else), optionally about one campaign, and writes back and forth with our staff. Who in the business sees a
 *    conversation (the opener and the SMS managers) and who may write on which side is row-level security on
 *    messaging.support_tickets and messaging.support_messages; a reply from us puts a notice in the opener's list
 *    (trigger in 0100). Not a live chat socket: the page reloads, which is enough for answers in minutes and costs
 *    nothing to run.
 *  - Scheduled reports: each person may ask for their own report every day, week or month at an hour (Lagos time) as
 *    Excel, CSV or PDF. The job emails a link only; the figures stay behind sign-in, under the same row-level security
 *    and download limits as the Reports page.
 *
 * Separate from index.ts because neither sends a text.
 */
import "server-only";
import { z } from "zod";
import type { Queryable } from "@/shared/db/client";
import { can, type Actor } from "@/platform/identity";
import { getTenant, getUser, userEmails, userNames } from "@/platform/identity";
import { hasProduct, partOn, partsOffFor } from "@/platform/identity";
import { SYSTEM_USER_ID, withPlatform } from "@/shared/db/tenant";
import { sendReportReady } from "./report-mail";
import { audit, countMine } from "@/shared/security/audit";
import { appUrl } from "@/shared/config";
import { asBusiness, asPlatform } from "./access";
import { featuresOff } from "./features";
import type { Meta, Result } from "./index";

const fail = (error: string, field?: string): { ok: false; error: string; field?: string } => ({ ok: false, error, ...(field ? { field } : {}) });
const meta4 = (m: Meta) => ({ ip: m.ip.slice(0, 100), userAgent: m.userAgent.slice(0, 400) });

// ---------- Support conversations ----------

/** What a conversation is about. Complaints are their own topic so we can count and answer them first. */
export const SUPPORT_TOPICS = ["delivery", "billing", "sender_id", "account", "complaint", "other"] as const;
/** One topic. */
export type SupportTopic = (typeof SUPPORT_TOPICS)[number];
/** The topics in words, for the business screens and the console. */
export const TOPIC_WORDS: Record<SupportTopic, string> = {
  delivery: "Texts not delivered", billing: "Credits and payments", sender_id: "Sender names", account: "My account", complaint: "A complaint", other: "Something else",
};
/** Open conversations a business may have at once, so a script can't fill our queue. */
export const SUPPORT_OPEN_MAX = 10;
/** Messages one person may write in an hour, across conversations (business side). */
export const SUPPORT_MESSAGES_PER_HOUR = 30;

/** A conversation in a list. */
export type TicketSummary = { id: string; topic: SupportTopic; subject: string; status: "open" | "answered" | "closed"; updatedAt: Date; openedBy: string;
  tenantId?: string; business?: string };
/** One message in a conversation. `author` is a first name for staff (never a staff account id) and the person's name for the business. */
export type TicketMessage = { id: string; fromUs: boolean; author: string; body: string; at: Date };
/** A whole conversation. */
export type Ticket = TicketSummary & { campaignId: string | null; messages: TicketMessage[] };

type TicketRow = { id: string; tenant_id: string; topic: SupportTopic; subject: string; status: TicketSummary["status"]; updated_at: Date; opened_by: string; campaign_id: string | null };
const TICKET_COLS = "id::text, tenant_id::text, topic, subject, status, updated_at, opened_by::text, campaign_id::text";

/** The conversations the person can see in their business, newest activity first (sms.send). Row-level security decides which. */
export function myTickets(actor: Actor): Promise<TicketSummary[]> {
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const rows = (await q.query<TicketRow>(`select ${TICKET_COLS} from messaging.support_tickets where tenant_id = $1 order by updated_at desc limit 100`, [tenantId])).rows;
    const names = await userNames(q, rows.map((r) => r.opened_by));
    return rows.map((r) => ({ id: r.id, topic: r.topic, subject: r.subject, status: r.status, updatedAt: r.updated_at, openedBy: names.get(r.opened_by) ?? "Someone who left" }));
  });
}

async function readTicket(q: Queryable, id: string, staffSide: boolean): Promise<Ticket | null> {
  const t = (await q.query<TicketRow>(`select ${TICKET_COLS} from messaging.support_tickets where id = $1`, [id])).rows[0];
  if (!t) return null;
  // Ordered by the table's number, not the text the select returns: "10" sorts before "7" as text (S-332).
  const msgs = (await q.query<{ id: string; from_platform: boolean; author_id: string | null; body: string; created_at: Date }>(
    "select m.id::text, m.from_platform, m.author_id::text, m.body, m.created_at from messaging.support_messages m where m.ticket_id = $1 order by m.id limit 500", [id])).rows;
  const names = await userNames(q, [t.opened_by, ...msgs.map((m) => m.author_id)]);
  // A business sees "Support" for our side, never a staff member's full name or account.
  const author = (m: (typeof msgs)[number]) => m.from_platform ? (staffSide ? (names.get(m.author_id ?? "") ?? "Staff") : "Support") : (names.get(m.author_id ?? "") ?? "Someone who left");
  return { id: t.id, topic: t.topic, subject: t.subject, status: t.status, updatedAt: t.updated_at, openedBy: names.get(t.opened_by) ?? "Someone who left",
    campaignId: t.campaign_id, messages: msgs.map((m) => ({ id: m.id, fromUs: m.from_platform, author: author(m), body: m.body, at: m.created_at })) };
}

/** One conversation the person can see, or null (sms.send). */
export function getTicket(actor: Actor, id: string): Promise<Ticket | null> {
  if (!z.string().uuid().safeParse(id).success) return Promise.resolve(null);
  return asBusiness(actor, "sms.send", (q) => readTicket(q, id, false));
}

const Body = z.string().trim().min(1, "Write your message.").max(4000, "Keep it to 4,000 characters.");
const NewTicket = z.object({
  topic: z.enum(SUPPORT_TOPICS, { message: "Choose what it’s about." }),
  subject: z.string().trim().min(3, "Give it a short title.").max(120, "Keep the title to 120 characters."),
  campaignId: z.string().uuid().optional().or(z.literal("")),
  body: Body,
}).strict();

/**
 * Opens a conversation with support (sms.send), with the first message. At most {@link SUPPORT_OPEN_MAX} open at once
 * per business and {@link SUPPORT_MESSAGES_PER_HOUR} messages an hour per person. A campaign named must be one the
 * person can see (the foreign key and row-level security together). Audited.
 */
export function openTicket(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string }>> {
  const p = NewTicket.safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0].message, String(p.error.issues[0].path[0] ?? "")));
  const d = p.data;
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    // One business's openings take turns, so two at once can't both pass the open-count check.
    await q.query("select pg_advisory_xact_lock(hashtextextended('sms.support_open:' || $1, 0))", [tenantId]);
    if (await countMine(q, "sms.support_written", 60) >= SUPPORT_MESSAGES_PER_HOUR) return fail("You’ve written a lot this hour. Wait a little, then try again.");
    // Counted as the system so the limit covers conversations other people opened, which this person can't see.
    const open = Number((await q.query<{ n: string }>("select messaging.support_open_count($1)::text n", [tenantId])).rows[0].n);
    if (open >= SUPPORT_OPEN_MAX) return fail(`Your business has ${SUPPORT_OPEN_MAX} open conversations. Close one that’s sorted, or add to an open one.`);
    if (d.campaignId) {
      const seen = (await q.query("select 1 from messaging.campaigns where id = $1 and tenant_id = $2", [d.campaignId, tenantId])).rowCount;
      if (!seen) return fail("Choose a campaign from your list.", "campaignId");
    }
    const id = (await q.query<{ id: string }>(`insert into messaging.support_tickets(tenant_id, opened_by, topic, subject, campaign_id)
      values ($1, app.current_user_id(), $2, $3, $4) returning id::text`, [tenantId, d.topic, d.subject, d.campaignId || null])).rows[0].id;
    await q.query("insert into messaging.support_messages(ticket_id, tenant_id, from_platform, author_id, body) values ($1,$2,false,app.current_user_id(),$3)", [id, tenantId, d.body]);
    await audit(q, { action: "sms.support_opened", targetType: "support_ticket", targetId: id, ...meta4(meta), metadata: { topic: d.topic } });
    await audit(q, { action: "sms.support_written", targetType: "support_ticket", targetId: id, ...meta4(meta) });
    return { ok: true, message: "Sent. We’ll answer here, and you’ll see a notice when we do.", data: { id } };
  });
}

/** Adds the person's message to a conversation they can see that isn't closed (sms.send). Opens it again if we'd answered. Audited. */
export function replyTicket(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = z.object({ id: z.string().uuid(), body: Body }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0].message, String(p.error.issues[0].path[0] ?? "")));
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    await q.query("select pg_advisory_xact_lock(hashtextextended('sms.support_write:' || app.current_user_id()::text, 0))");
    if (await countMine(q, "sms.support_written", 60) >= SUPPORT_MESSAGES_PER_HOUR) return fail("You’ve written a lot this hour. Wait a little, then try again.");
    const t = (await q.query<{ status: string }>("select status from messaging.support_tickets where id = $1 and tenant_id = $2 for update", [p.data.id, tenantId])).rows[0];
    if (!t) return fail("We couldn’t find that conversation. Open the list again.");
    if (t.status === "closed") return fail("This conversation is closed. Open a new one and mention this one.");
    await q.query("insert into messaging.support_messages(ticket_id, tenant_id, from_platform, author_id, body) values ($1,$2,false,app.current_user_id(),$3)", [p.data.id, tenantId, p.data.body]);
    await q.query("update messaging.support_tickets set status = 'open', updated_at = now() where id = $1", [p.data.id]);
    await audit(q, { action: "sms.support_written", targetType: "support_ticket", targetId: p.data.id, ...meta4(meta) });
    return { ok: true, message: "Sent.", data: undefined };
  });
}

/** Closes a conversation the person can see (sms.send): it's sorted. Nothing more can be written in it. Audited. */
export function closeTicket(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = z.object({ id: z.string().uuid() }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail("We couldn’t find that conversation. Open the list again."));
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const r = await q.query("update messaging.support_tickets set status = 'closed', closed_at = now(), updated_at = now() where id = $1 and tenant_id = $2 and status <> 'closed'", [p.data.id, tenantId]);
    if (!r.rowCount) return fail("That conversation is already closed or isn’t yours to close.");
    await audit(q, { action: "sms.support_closed", targetType: "support_ticket", targetId: p.data.id, ...meta4(meta) });
    return { ok: true, message: "Closed. Open a new conversation any time.", data: undefined };
  });
}

/** Conversations for the console (platform.sms.manage): open and waiting first, then the rest, newest activity first. */
export function consoleTickets(actor: Actor, input: { status?: string } = {}): Promise<TicketSummary[]> {
  const status = ["open", "answered", "closed"].includes(input.status ?? "") ? input.status! : null;
  return asPlatform(actor, async (q) => {
    const rows = (await q.query<TicketRow>(`select ${TICKET_COLS} from messaging.support_tickets where ($1::text is null or status = $1)
      order by (status = 'open') desc, (topic = 'complaint') desc, updated_at desc limit 200`, [status])).rows;
    const [names, tenants] = await Promise.all([userNames(q, rows.map((r) => r.opened_by)), tenantNameMap(q, rows.map((r) => r.tenant_id))]);
    return rows.map((r) => ({ id: r.id, topic: r.topic, subject: r.subject, status: r.status, updatedAt: r.updated_at, openedBy: names.get(r.opened_by) ?? "Someone who left",
      tenantId: r.tenant_id, business: tenants.get(r.tenant_id) ?? "A business" }));
  });
}

async function tenantNameMap(q: Queryable, ids: string[]): Promise<Map<string, string>> {
  const { tenantNames } = await import("@/platform/identity");
  return tenantNames(q, ids);
}

/**
 * One conversation for the console (platform.sms.manage). Staff see each other's names; the business never does.
 * Opening one is audited (sms.support_viewed): a conversation can hold a business's customers' numbers (S-292).
 */
export function consoleTicket(actor: Actor, id: string, meta?: Meta): Promise<(Ticket & { business: string }) | null> {
  if (!z.string().uuid().safeParse(id).success) return Promise.resolve(null);
  return asPlatform(actor, async (q) => {
    const t = await readTicket(q, id, true);
    if (!t) return null;
    const tid = (await q.query<{ t: string }>("select tenant_id::text t from messaging.support_tickets where id = $1", [id])).rows[0].t;
    await audit(q, { action: "sms.support_viewed", tenantId: tid, targetType: "support_ticket", targetId: id, ...(meta ? meta4(meta) : {}) });
    return { ...t, tenantId: tid, business: (await tenantNameMap(q, [tid])).get(tid) ?? "A business" };
  });
}

/**
 * Our answer in a conversation (platform.sms.manage). Marks it answered (or closes it when `close` is set); the
 * trigger in 0100 puts a notice in the opener's list. Staff can answer a closed one too (to follow up a complaint),
 * which opens it again as answered. Audited.
 */
export function answerTicket(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = z.object({ id: z.string().uuid(), body: Body, close: z.boolean().optional() }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0].message, String(p.error.issues[0].path[0] ?? "")));
  return asPlatform(actor, async (q) => {
    const t = (await q.query<{ tenant_id: string }>("select tenant_id::text from messaging.support_tickets where id = $1 for update", [p.data.id])).rows[0];
    if (!t) return fail("We couldn’t find that conversation.");
    await q.query("insert into messaging.support_messages(ticket_id, tenant_id, from_platform, author_id, body) values ($1,$2,true,app.current_user_id(),$3)", [p.data.id, t.tenant_id, p.data.body]);
    await q.query(`update messaging.support_tickets set status = $2, updated_at = now(), closed_at = case when $2 = 'closed' then now() else null end where id = $1`,
      [p.data.id, p.data.close ? "closed" : "answered"]);
    await audit(q, { action: "sms.support_answered", tenantId: t.tenant_id, targetType: "support_ticket", targetId: p.data.id, ...meta4(meta), metadata: { closed: !!p.data.close } });
    return { ok: true, message: p.data.close ? "Answered and closed." : "Answered. They’ll see a notice.", data: undefined };
  });
}

// ---------- Scheduled reports ----------

/** How often a report goes out. */
export const REPORT_EVERY = ["day", "week", "month"] as const;
/** Scheduled reports one person may keep. */
export const SCHEDULES_MAX = 5;
/** Schedules the job handles in one run (the rest wait for the next run, a few minutes later). */
const SCHEDULES_PER_RUN = 100;
/** Lagos is UTC+1 all year (no summer time), so "17:00 Lagos" is 16:00 UTC. */
const LAGOS_OFFSET_H = 1;

/** A person's scheduled report as the Reports page shows it. */
export type ReportSchedule = { id: string; every: (typeof REPORT_EVERY)[number]; hour: number; format: "xlsx" | "csv" | "pdf"; nextAt: Date; lastSentAt: Date | null };

/**
 * When a schedule next goes out after `after`: daily at the hour (Lagos), weekly on Monday at the hour, monthly on the
 * 1st at the hour. Exported for tests.
 */
export function nextReportAt(every: ReportSchedule["every"], hour: number, after: Date): Date {
  // Work in "Lagos wall time" by shifting the clock, then shift back.
  const local = new Date(after.getTime() + LAGOS_OFFSET_H * 3_600_000);
  const c = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hour));
  const later = (d: Date) => d.getTime() > local.getTime();
  if (every === "day") { if (!later(c)) c.setUTCDate(c.getUTCDate() + 1); }
  else if (every === "week") {
    c.setUTCDate(c.getUTCDate() + ((8 - c.getUTCDay()) % 7)); // the coming Monday (today if Monday)
    if (!later(c)) c.setUTCDate(c.getUTCDate() + 7);
  } else {
    c.setUTCDate(1);
    if (!later(c)) c.setUTCMonth(c.getUTCMonth() + 1);
  }
  return new Date(c.getTime() - LAGOS_OFFSET_H * 3_600_000);
}

/** The days a report sent at `at` covers (UTC days, as the Reports page counts them): today, the 7 days before, or last month. */
export function reportWindow(every: ReportSchedule["every"], at: Date): { from: string; to: string } {
  const local = new Date(at.getTime() + LAGOS_OFFSET_H * 3_600_000);
  const d = (x: Date) => x.toISOString().slice(0, 10);
  const today = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()));
  if (every === "day") return { from: d(today), to: d(today) };
  if (every === "week") { const to = new Date(today); to.setUTCDate(to.getUTCDate() - 1); const from = new Date(today); from.setUTCDate(from.getUTCDate() - 7); return { from: d(from), to: d(to) }; }
  const from = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1));
  const to = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 0));
  return { from: d(from), to: d(to) };
}

/** The signed-in person's scheduled reports (sms.send). Row-level security shows only their own. */
export function mySchedules(actor: Actor): Promise<ReportSchedule[]> {
  return asBusiness(actor, "sms.send", async (q, tenantId) => (await q.query(`select id::text, every, hour, format, next_at, last_sent_at
      from messaging.report_schedules where tenant_id = $1 and user_id = app.current_user_id() order by created_at`, [tenantId])).rows
    .map((r) => ({ id: r.id, every: r.every, hour: r.hour, format: r.format, nextAt: r.next_at, lastSentAt: r.last_sent_at })));
}

const NewSchedule = z.object({
  every: z.enum(REPORT_EVERY, { message: "Choose how often." }),
  hour: z.coerce.number().int().min(0, "Choose an hour.").max(23, "Choose an hour."),
  format: z.enum(["xlsx", "csv", "pdf"], { message: "Choose a file type." }),
}).strict();

/**
 * Asks for a report by email every day, week or month (sms.send, and downloads on for the business). At most
 * {@link SCHEDULES_MAX} per person. The email carries a link only. Audited.
 */
export function saveSchedule(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string }>> {
  const p = NewSchedule.safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0].message, String(p.error.issues[0].path[0] ?? "")));
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const { featureRefusal } = await import("./features");
    const off = await featureRefusal(q, tenantId, "exports");
    if (off) return fail(off);
    await q.query("select pg_advisory_xact_lock(hashtextextended('sms.report_schedule:' || app.current_user_id()::text, 0))");
    const n = Number((await q.query<{ n: string }>("select count(*)::text n from messaging.report_schedules where tenant_id = $1 and user_id = app.current_user_id()", [tenantId])).rows[0].n);
    if (n >= SCHEDULES_MAX) return fail(`You have ${SCHEDULES_MAX} scheduled reports. Stop one first.`);
    const next = nextReportAt(p.data.every, p.data.hour, new Date());
    const id = (await q.query<{ id: string }>(`insert into messaging.report_schedules(tenant_id, user_id, every, hour, format, next_at)
      values ($1, app.current_user_id(), $2, $3, $4, $5) returning id::text`, [tenantId, p.data.every, p.data.hour, p.data.format, next])).rows[0].id;
    await audit(q, { action: "sms.report_scheduled", targetType: "report_schedule", targetId: id, ...meta4(meta), metadata: { ...p.data } });
    return { ok: true, message: "Scheduled. The first email goes out " + next.toLocaleString("en-GB", { timeZone: "Africa/Lagos", dateStyle: "medium", timeStyle: "short" }) + ".", data: { id } };
  });
}

/** Stops one of the person's scheduled reports (sms.send). Audited. */
export function deleteSchedule(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = z.object({ id: z.string().uuid() }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail("We couldn’t find that report. Reload the page."));
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const r = await q.query("delete from messaging.report_schedules where id = $1 and tenant_id = $2 and user_id = app.current_user_id()", [p.data.id, tenantId]);
    if (!r.rowCount) return fail("We couldn’t find that report. Reload the page.");
    await audit(q, { action: "sms.report_unscheduled", targetType: "report_schedule", targetId: p.data.id, ...meta4(meta) });
    return { ok: true, message: "Stopped.", data: undefined };
  });
}

/**
 * The scheduled job (every few minutes): emails a link for each report that is due, then moves it to its next time.
 * A person who has left, lost SMS sending, or whose business has downloads switched off or SMS removed gets nothing
 * (the schedule just moves on, so it starts again if they get it back).
 *
 * Due schedules are claimed in one short transaction (messaging.claim_report_schedules), the emails go out with no
 * transaction open, and each schedule is moved on in its own short transaction, so one failed email never holds up the
 * rest (S-290). The email key is the schedule and its due time, so a run that dies after sending never sends the same
 * report twice; a failed schedule is tried again when its 15-minute claim runs out.
 */
export async function sendDueReports(now = new Date()): Promise<{ sent: number; skipped: number; failed: number }> {
  type Due = { id: string; tenant_id: string; user_id: string; every: ReportSchedule["every"]; hour: number; format: ReportSchedule["format"]; next_at: Date };
  const sys = <T>(fn: (q: Queryable) => Promise<T>) => withPlatform({ userId: SYSTEM_USER_ID }, fn);
  const due = await sys(async (q) => (await q.query<Due>(
    "select id::text, tenant_id::text, user_id::text, every, hour, format, next_at from messaging.claim_report_schedules($1)", [SCHEDULES_PER_RUN])).rows);
  if (!due.length) return { sent: 0, skipped: 0, failed: 0 };
  // Everything the checks need, read once for the whole batch.
  const userIds = [...new Set(due.map((s) => s.user_id))], tenantIds = [...new Set(due.map((s) => s.tenant_id))];
  const { emails, users, tenants, off, parts } = await sys(async (q) => ({
    emails: await userEmails(q, userIds),
    users: new Map((await Promise.all(userIds.map((id) => getUser(q, id)))).filter((u) => u).map((u) => [u!.id, u!])),
    tenants: new Map((await Promise.all(tenantIds.map((id) => getTenant(q, id)))).filter((t) => t).map((t) => [t!.id, t!])),
    off: new Map(await Promise.all(tenantIds.map(async (id) => [id, await featuresOff(q, id)] as const))),
    parts: new Map(await Promise.all(tenantIds.map(async (id) => [id, await partsOffFor(q, id)] as const))),
  }));
  let sent = 0, skipped = 0, failed = 0;
  for (const s of due) {
    const user = users.get(s.user_id), tenant = tenants.get(s.tenant_id);
    const ok = !!user && !!tenant && user.status === "active" && user.tenantId === s.tenant_id && tenant.status === "active" && hasProduct(tenant.products, "sms")
      // Reports switched off above the business, or for this person: nothing is emailed until it is on again.
      && partOn([...(parts.get(s.tenant_id) ?? []), ...user.partsOff], "messaging.reports")
      && !(off.get(s.tenant_id) ?? []).includes("exports") && emails.has(s.user_id)
      && can({ userId: user.id, tenantId: user.tenantId, role: user.role as Actor["role"], products: tenant.products, services: user.services }, "sms.send", { tenantId: s.tenant_id });
    if (ok) {
      const w = reportWindow(s.every, s.next_at);
      try {
        await sendReportReady(emails.get(s.user_id)!, s.tenant_id, `sms-report:${s.id}:${s.next_at.getTime()}`,
          { business: tenant!.name, every: s.every, format: s.format, url: `${appUrl()}/sms/reports/export?format=${s.format}&from=${w.from}&to=${w.to}` });
      } catch (e) {
        // Left claimed: tried again in 15 minutes. Logged without the address.
        console.error(JSON.stringify({ level: "error", msg: "scheduled SMS report email failed", schedule: s.id, error: String((e as Error)?.message ?? e).slice(0, 200) }));
        failed++;
        continue;
      }
      sent++;
    } else skipped++;
    await sys((q) => q.query("update messaging.report_schedules set next_at = $2, claimed_until = null, last_sent_at = case when $3 then $4::timestamptz else last_sent_at end where id = $1",
      [s.id, nextReportAt(s.every, s.hour, new Date(Math.max(now.getTime(), s.next_at.getTime()))), ok, now]));
  }
  return { sent, skipped, failed };
}
