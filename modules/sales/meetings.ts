/**
 * Meetings booked from a lead on the rep's own calendar. The calendar holds the event (with its video link and the
 * contact's invitation); we keep the meeting on the lead, its timeline and the dashboard, and read changes back from
 * the calendar (two-way sync). Provider names never appear here: the calendar facade hides them.
 */
import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { publish } from "@/shared/events/outbox";
import { isOptedOut } from "@/modules/privacy/optouts";
import * as I from "@/modules/integrations";
import { Id, log, ok, read, refuse, run, type Ctx, type Meta, type Result } from "./common";
import { ownLead } from "./leads";
import * as R from "./repo";

/** The meeting lengths a rep can book. */
export const DURATIONS = [15, 30, 45, 60] as const;
/** Whether a meeting is still on. */
export type MeetingStatus = "scheduled" | "cancelled";
/** The prospect's answer to the invitation. */
export type Response = "needs_action" | "accepted" | "declined" | "tentative";
/** A meeting booked with a lead. */
export type Meeting = { id: string; leadId: string; ownerId: string; title: string; startsAt: Date; endsAt: Date; timeZone: string; joinUrl: string | null;
  status: MeetingStatus; response: Response; demo: boolean };
type Row = { id: string; lead_id: string; owner_id: string; title: string; starts_at: Date; ends_at: Date; time_zone: string; join_url: string | null; status: MeetingStatus; response: Response; demo: boolean };
const toMeeting = (r: Row): Meeting => ({ id: r.id, leadId: r.lead_id, ownerId: r.owner_id, title: r.title, startsAt: r.starts_at, endsAt: r.ends_at, timeZone: r.time_zone,
  joinUrl: r.join_url, status: r.status, response: r.response, demo: r.demo });
const COLS = "id, lead_id, owner_id, title, starts_at, ends_at, time_zone, join_url, status, response, demo";

/** How each response is shown. */
export const RESPONSE_LABEL: Record<Response, string> = { needs_action: "Not answered yet", accepted: "Accepted", declined: "Declined", tentative: "Maybe" };

/** "Tue 9 Dec, 10:30" in the meeting's own time zone. */
export function meetingTime(d: Date, timeZone: string): string {
  const tz = I.isTimeZone(timeZone) ? timeZone : "UTC";
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" })
    .formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.weekday} ${p.day} ${p.month}, ${p.hour}:${p.minute} ${p.timeZoneName ?? ""}`.trim();
}

// ---------- Reads ----------

/** The current person's calendar: connected, demo, needs reconnecting, or not connected (with what they can connect). */
export function myCalendar(actor: Actor) {
  return read(actor, (c) => I.myCalendar.status(c.q));
}

/** A lead's latest meetings, newest first. */
export async function meetingsForLead(q: Queryable, tenantId: string, leadId: string): Promise<Meeting[]> {
  return (await q.query<Row>(`select ${COLS} from sales.meetings where tenant_id = $1 and lead_id = $2 order by starts_at desc limit 20`, [tenantId, leadId])).rows.map(toMeeting);
}
/** Scheduled meetings from now on, for one person or (null) everyone. */
export async function upcoming(q: Queryable, tenantId: string, ownerId: string | null, days = 7, limit = 8) {
  return (await q.query<Row & { lead: string; company: string }>(`select m.${COLS.split(", ").join(", m.")}, ct.name lead, co.name company from sales.meetings m
    join sales.leads l on l.id = m.lead_id join sales.contacts ct on ct.id = l.contact_id join sales.companies co on co.id = l.company_id
    where m.tenant_id = $1 and ($2::uuid is null or m.owner_id = $2) and m.status = 'scheduled' and m.ends_at > now() and m.starts_at < now() + make_interval(days => $3)
    order by m.starts_at limit $4`, [tenantId, ownerId, days, limit])).rows.map((r) => ({ ...toMeeting(r), lead: r.lead, company: r.company }));
}
/** Meetings booked since a time (for this month's count), for one person or everyone. */
export async function bookedSince(q: Queryable, tenantId: string, ownerId: string | null, since: Date): Promise<number> {
  return (await q.query<{ n: number }>("select count(*)::int n from sales.meetings where tenant_id = $1 and ($2::uuid is null or owner_id = $2) and created_at >= $3",
    [tenantId, ownerId, since])).rows[0].n;
}

/** Free times on the rep's calendar for a meeting with this lead. */
export function freeTimes(actor: Actor, input: { leadId: string; durationMin: number; timeZone: string }) {
  return run(actor, "sales.workspace", async (c) => {
    const p = Ask.parse(input);
    const l = (await ownLead(c, p.leadId, { forWrite: true }))!;
    await bookable(c, l);
    return ok(await calendarCall(() => I.myCalendar.freeTimes(c.q, { timeZone: p.timeZone, durationMin: p.durationMin, days: 7 })), "");
  });
}

// ---------- Writes ----------

const Zone = z.string().max(64).refine((tz) => I.isTimeZone(tz), "Pick your time zone.");
const Ask = z.object({ leadId: z.string(), durationMin: z.coerce.number().refine((n) => (DURATIONS as readonly number[]).includes(n), "Pick 15, 30, 45 or 60 minutes."), timeZone: Zone });
const Book = Ask.extend({
  start: z.string().datetime({ offset: true, message: "Pick a time." }),
  title: z.string().trim().min(1, "Give the meeting a title.").max(120, "Keep the title under 120 characters."),
  note: z.string().trim().max(1000, "Keep the note under 1,000 characters.").default(""),
});

/** Who may be invited: not opted out anywhere, not on this business's do-not-contact list, and with an email to invite. */
async function bookable(c: Ctx, l: R.LeadRow) {
  if (await isOptedOut(c.q, { email: l.email, phone: l.phone })) refuse(`${l.name} asked not to be contacted, so you can’t invite them.`);
  if (!l.email) refuse(`Reveal ${l.name}’s email first, so the invitation has somewhere to go.`);
  if ((await R.suppressedValues(c.q, c.tenantId)).has(l.email!.toLowerCase())) refuse(`${l.name} is on your do-not-contact list.`);
  if (l.stage === "won" || l.stage === "lost") refuse("This lead is closed. Move it back to an open stage to book a meeting.");
}

/** Provider trouble becomes a message the rep can act on; nothing is half-booked. */
async function calendarCall<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); }
  catch (e) {
    if (e instanceof I.CalendarNotConnected) return refuse(e.message);
    if (e instanceof I.ProviderUnavailable) return refuse("We couldn’t reach your calendar just now. Nothing was booked or changed. Try again in a minute.");
    throw e;
  }
}

function futureSlot(startIso: string, durationMin: number) {
  const start = new Date(startIso);
  if (+start < Date.now() + 5 * 60_000) refuse("That time has passed. Pick a later one.", "start");
  if (+start > Date.now() + 90 * 86400_000) refuse("Pick a time in the next 90 days.", "start");
  return { start: start.toISOString(), end: new Date(+start + durationMin * 60_000).toISOString() };
}

/**
 * Books a meeting with the lead's contact on the rep's calendar: checks the time is still free, creates the event with
 * the calendar's video link and invitation, then records the meeting on the lead, moves the stage to "Meeting booked",
 * sets the next step, writes the timeline and audit entries and publishes meeting.booked, all in one transaction.
 * If our record can't be saved, the calendar event is cancelled again.
 */
export function bookMeeting(actor: Actor, meta: Meta, input: z.input<typeof Book>): Promise<Result<{ meetingId: string; joinUrl: string | null }>> {
  return run(actor, "sales.workspace", async (c) => {
    const p = Book.parse(input);
    const l = (await ownLead(c, p.leadId, { forWrite: true }))!;
    await bookable(c, l);
    const t = futureSlot(p.start, p.durationMin);
    if (!(await calendarCall(() => I.myCalendar.isFree(c.q, t)))) refuse("Something new is on your calendar at that time. Pick another.", "start");
    const meetingId = (await c.q.query<{ id: string }>("select gen_random_uuid() id")).rows[0].id;
    const booked = await calendarCall(() => I.myCalendar.book(c.q, { meetingId, contactEmail: l.email!,
      event: { title: p.title, start: t.start, end: t.end, timeZone: p.timeZone, description: p.note || undefined, attendees: [] } }));
    try {
      await c.q.query(`insert into sales.meetings(id, tenant_id, lead_id, owner_id, title, starts_at, ends_at, time_zone, join_url, demo) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [meetingId, c.tenantId, l.id, c.userId, p.title, t.start, t.end, p.timeZone, booked.joinUrl, booked.demo]);
      const when = meetingTime(new Date(t.start), p.timeZone);
      await R.addActivity(c.q, c.tenantId, { leadId: l.id, userId: c.userId, kind: "meeting", outcome: null,
        notes: `Meeting booked for ${when} (${p.durationMin} min). Invitation sent${booked.joinUrl ? " with a video link" : ""}.` });
      await R.updateLead(c.q, c.tenantId, l.id, { stage: ["new", "contacted"].includes(l.stage) ? "meeting" : undefined, nextStep: `Meeting: ${p.title}`.slice(0, 200), nextAt: new Date(t.start) });
      await publish(c.q, { type: "meeting.booked", payload: { leadId: l.id, meetingId, at: t.start } });
      await log(c, meta, { action: "meeting.booked", targetType: "lead", targetId: l.id, label: `Booked a meeting with ${l.name} for ${when}` });
      return ok({ meetingId, joinUrl: booked.joinUrl }, `Meeting booked with ${l.name}. They’ve been sent the invitation.`);
    } catch (e) {
      await I.myCalendar.unbook(c.q, meetingId);
      throw e;
    }
  });
}

async function ownMeeting(c: Ctx, meetingId: string): Promise<Meeting & { lead: R.LeadRow }> {
  const id = Id("That meeting no longer exists.").parse(meetingId);
  const m = (await c.q.query<Row>(`select ${COLS} from sales.meetings where tenant_id = $1 and id = $2 for update`, [c.tenantId, id])).rows[0];
  if (!m) return refuse("That meeting no longer exists.");
  if (!c.seesTeam && m.owner_id !== c.userId) refuse("That meeting isn’t yours.");
  // The event is on the booker's calendar: only they can move or cancel it from here.
  if (m.owner_id !== c.userId) refuse("This meeting is on someone else’s calendar. Ask them to change it.");
  if (m.status === "cancelled") refuse("That meeting was already cancelled.");
  const lead = (await ownLead(c, m.lead_id, { forWrite: true }))!;
  return { ...toMeeting(m), lead };
}

const Move = z.object({ meetingId: z.string(), start: z.string().datetime({ offset: true, message: "Pick a time." }), timeZone: Zone });

/** Moves the meeting on the rep's calendar (the contact gets the update) and on the lead. */
export function moveMeeting(actor: Actor, meta: Meta, input: z.input<typeof Move>): Promise<Result<undefined>> {
  return run(actor, "sales.workspace", async (c) => {
    const p = Move.parse(input);
    const m = await ownMeeting(c, p.meetingId);
    const t = futureSlot(p.start, Math.round((+m.endsAt - +m.startsAt) / 60_000));
    if (!(await calendarCall(() => I.myCalendar.isFree(c.q, t)))) refuse("Something is already on your calendar at that time. Pick another.", "start");
    await calendarCall(() => I.myCalendar.move(c.q, m.id, { ...t, timeZone: p.timeZone }));
    await applyMove(c.q, c.tenantId, m, t, c.userId, "rep");
    await log(c, meta, { action: "meeting.moved", targetType: "lead", targetId: m.leadId, label: `Moved the meeting with ${m.lead.name}`,
      field: "Time", before: meetingTime(m.startsAt, m.timeZone), after: meetingTime(new Date(t.start), m.timeZone) });
    return ok(undefined, `Meeting moved. ${m.lead.name} has been sent the new time.`);
  });
}

/** Cancels the meeting on the rep's calendar (the contact is told) and records it on the lead. */
export function cancelMeeting(actor: Actor, meta: Meta, input: { meetingId: string }): Promise<Result<undefined>> {
  return run(actor, "sales.workspace", async (c) => {
    const m = await ownMeeting(c, input.meetingId);
    await calendarCall(() => I.myCalendar.cancel(c.q, m.id));
    await applyCancel(c.q, c.tenantId, m, c.userId, "rep");
    await log(c, meta, { action: "meeting.cancelled", targetType: "lead", targetId: m.leadId, label: `Cancelled the meeting with ${m.lead.name}` });
    return ok(undefined, `Meeting cancelled. ${m.lead.name} has been told.`);
  });
}

async function applyMove(q: Queryable, tenantId: string, m: Meeting, t: { start: string; end: string }, userId: string, by: "rep" | "calendar") {
  await q.query("update sales.meetings set starts_at = $3, ends_at = $4, updated_at = now() where tenant_id = $1 and id = $2", [tenantId, m.id, t.start, t.end]);
  const when = meetingTime(new Date(t.start), m.timeZone);
  await R.addActivity(q, tenantId, { leadId: m.leadId, userId, kind: "meeting", outcome: null, notes: by === "rep" ? `Meeting moved to ${when}.` : `Meeting moved to ${when} in the calendar.` });
  await q.query("update sales.leads set next_at = $3, updated_at = now() where tenant_id = $1 and id = $2 and next_at = $4", [tenantId, m.leadId, t.start, m.startsAt]);
  await publish(q, { type: "meeting.rescheduled", payload: { leadId: m.leadId, meetingId: m.id, at: t.start, by } });
}
async function applyCancel(q: Queryable, tenantId: string, m: Meeting, userId: string, by: "rep" | "calendar") {
  await q.query("update sales.meetings set status = 'cancelled', cancelled_at = now(), updated_at = now() where tenant_id = $1 and id = $2", [tenantId, m.id]);
  await R.addActivity(q, tenantId, { leadId: m.leadId, userId, kind: "meeting", outcome: null,
    notes: by === "rep" ? `Meeting on ${meetingTime(m.startsAt, m.timeZone)} cancelled.` : `Meeting on ${meetingTime(m.startsAt, m.timeZone)} was cancelled in the calendar.` });
  await q.query("update sales.leads set next_at = null, next_step = '', updated_at = now() where tenant_id = $1 and id = $2 and next_at = $3", [tenantId, m.leadId, m.startsAt]);
  await publish(q, { type: "meeting.cancelled", payload: { leadId: m.leadId, meetingId: m.id, by } });
}

// ---------- Two-way sync ----------

/**
 * Reads one person's upcoming meetings back from their calendar and applies what changed there: a new time, a
 * cancellation (or a deleted event), or the contact's answer. Runs as that person (the system acting for them), so RLS
 * keeps it to their business and the calendar sign-in is theirs. Called after a verified change notification and on a
 * schedule. Never throws for a calendar that can't be read: those meetings are simply tried again next time.
 */
export async function syncMeetings(who: { tenantId: string; userId: string }): Promise<{ checked: number; changed: number }> {
  return withTenant({ tenantId: who.tenantId, userId: who.userId, role: "sales" }, async (q) => {
    const mine = (await q.query<Row>(`select ${COLS} from sales.meetings where tenant_id = $1 and owner_id = $2 and status = 'scheduled'
      and ends_at > now() - interval '1 day' order by starts_at limit 50 for update`, [who.tenantId, who.userId])).rows.map(toMeeting);
    let changed = 0;
    let states = new Map<string, Awaited<ReturnType<typeof I.myCalendar.readEvents>> extends Map<string, infer V> ? V : never>();
    try { states = await I.myCalendar.readEvents(q, mine.map((m) => m.id)); } catch (e) { if (!(e instanceof I.CalendarNotConnected)) throw e; }
    for (const m of mine) {
      if (!states.has(m.id)) continue;
      const s = states.get(m.id) ?? null;
      if (!s || s.status === "cancelled") { await applyCancel(q, who.tenantId, m, who.userId, "calendar"); changed++; continue; }
      if (s.start !== m.startsAt.toISOString() || s.end !== m.endsAt.toISOString()) { await applyMove(q, who.tenantId, m, { start: s.start, end: s.end }, who.userId, "calendar"); changed++; }
      const lead = await R.getLead(q, who.tenantId, m.leadId);
      const answer = lead?.email ? s.attendees.find((a) => a.email === lead.email!.toLowerCase())?.response : undefined;
      if (answer && answer !== m.response) {
        await q.query("update sales.meetings set response = $3, updated_at = now() where tenant_id = $1 and id = $2", [who.tenantId, m.id, answer]);
        if (answer !== "needs_action")
          await R.addActivity(q, who.tenantId, { leadId: m.leadId, userId: who.userId, kind: "meeting", outcome: null,
            notes: `${lead!.name} ${answer === "accepted" ? "accepted" : answer === "declined" ? "declined" : "said maybe to"} the meeting on ${meetingTime(m.startsAt, m.timeZone)}.` });
        await publish(q, { type: "meeting.responded", payload: { leadId: m.leadId, meetingId: m.id, response: answer } });
        changed++;
      }
      const title = s.title.slice(0, 200) || m.title;
      if (title !== m.title || (s.joinUrl ?? null) !== m.joinUrl)
        await q.query("update sales.meetings set title = $3, join_url = $4, updated_at = now() where tenant_id = $1 and id = $2", [who.tenantId, m.id, title, s.joinUrl]);
    }
    await I.myCalendar.markSynced(q);
    await I.myCalendar.ensureWatch(q).catch(() => false);
    return { checked: mine.length, changed };
  });
}

/** Scheduled: re-reads everyone whose calendar sent a notice or is due a check. Errors for one person never stop the rest. */
export async function syncDueMeetings(): Promise<{ people: number; changed: number; failed: number }> {
  let changed = 0, failed = 0;
  const due = await I.myCalendar.dueForSync();
  for (const who of due) {
    try { changed += (await syncMeetings(who)).changed; }
    catch (e) { failed++; console.error(JSON.stringify({ level: "error", msg: "meeting sync failed", error: (e as Error).message.slice(0, 200) })); }
  }
  return { people: due.length, changed, failed };
}
