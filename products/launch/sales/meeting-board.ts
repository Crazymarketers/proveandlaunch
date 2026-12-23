/**
 * The Meetings workspace (handoff screens 3.12 and 3.13): upcoming meetings, the ones that need something (an outcome
 * after the meeting, or an invitation that wasn't accepted), the outcome ledger, and the week's numbers. Meetings are
 * booked on each person's own calendar (meetings.ts); this file only reads them and records how they went.
 *
 * A salesperson sees and changes only their own meetings (row-level security); the owner sees the team's.
 */

import "server-only";
import { z } from "zod";
import type { Actor } from "@/platform/identity";
import { Id, log, ok, refuse, run, writable, type Ctx, type Meta, type Result } from "./common";
import { ownLead, logActivityIn } from "./leads";
import { sendLeadEmail } from "./email";
import { meetingTime, type Meeting } from "./meetings";
import { teamSellers } from "./workspace";
import type { Outcome } from "./repo";

/** How a meeting went. */
export type MeetingOutcome = "went_well" | "needs_follow_up" | "not_a_fit" | "no_show";
/** The outcomes a meeting can be tagged with, in the order shown. Outcomes feed Learning. */
export const MEETING_OUTCOMES: [MeetingOutcome, string][] = [["went_well", "Went well"], ["needs_follow_up", "Needs follow-up"], ["not_a_fit", "Not a fit"], ["no_show", "No-show"]];
/** The words shown for each meeting outcome. */
export const MEETING_OUTCOME_LABEL = Object.fromEntries(MEETING_OUTCOMES) as Record<MeetingOutcome, string>;

/** One meeting on the board, with its lead, company and owner. */
export type BoardMeeting = Meeting & {
  lead: string; title2: string; company: string; email: string | null; owner: string; mine: boolean; when: string; outcome: MeetingOutcome | null; remindedAt: Date | null;
  needs: string | null; createdAt: Date; leadCreatedAt: Date;
};

type Row = { id: string; lead_id: string; owner_id: string; title: string; starts_at: Date; ends_at: Date; time_zone: string; join_url: string | null; status: "scheduled" | "cancelled";
  response: Meeting["response"]; demo: boolean; outcome: MeetingOutcome | null; reminded_at: Date | null; created_at: Date; lead: string; lead_title: string; company: string; email: string | null; lead_created: Date };

const DAY = 86_400_000;

/** Why a meeting needs the person: no outcome after it ended, or the invitation was declined or not answered close to the time. */
function needsFor(m: Row, now = Date.now()): string | null {
  if (m.status !== "scheduled") return null;
  if (+m.ends_at < now && !m.outcome) return "Log how it went";
  if (+m.starts_at > now && m.response === "declined") return "They declined: propose new times";
  if (+m.starts_at > now && m.response === "needs_action" && +m.starts_at - now < 2 * DAY) return "Not accepted yet: send a reminder";
  return null;
}

async function rows(c: Ctx, where: string, args: unknown[]): Promise<BoardMeeting[]> {
  const r = (await c.q.query<Row>(`select m.id, m.lead_id, m.owner_id, m.title, m.starts_at, m.ends_at, m.time_zone, m.join_url, m.status, m.response, m.demo, m.outcome, m.reminded_at,
      m.created_at, ct.name lead, ct.title lead_title, co.name company, ct.email, l.created_at lead_created
    from sales.meetings m join sales.leads l on l.id = m.lead_id join sales.contacts ct on ct.id = l.contact_id join sales.companies co on co.id = l.company_id
    where m.tenant_id = $1 and ${where}`, [c.tenantId, ...args])).rows;
  const names = new Map((await teamSellers({ q: c.q, tenantId: c.tenantId, userId: c.userId, isOwner: c.isOwner, seesTeam: c.seesTeam })).map((s) => [s.id, s.name]));
  return r.map((m) => ({ id: m.id, leadId: m.lead_id, ownerId: m.owner_id, title: m.title, startsAt: m.starts_at, endsAt: m.ends_at, timeZone: m.time_zone, joinUrl: m.join_url,
    status: m.status, response: m.response, demo: m.demo, lead: m.lead, title2: m.lead_title, company: m.company, email: m.email, owner: m.owner_id === c.userId ? "You" : names.get(m.owner_id) ?? "A teammate",
    mine: m.owner_id === c.userId, when: meetingTime(m.starts_at, m.time_zone), outcome: m.outcome, remindedAt: m.reminded_at, needs: needsFor(m), createdAt: m.created_at, leadCreatedAt: m.lead_created }));
}

/** The board: upcoming (next 14 days), needs action, recent outcomes, and this week's numbers. */
export function meetingBoard(actor: Actor): Promise<Result<{ upcoming: BoardMeeting[]; needs: BoardMeeting[]; outcomes: BoardMeeting[];
  stats: { bookedWeek: number; heldWeek: number; showRate: number | null; noShows: number; daysToBook: number | null } }>> {
  return run(actor, "sales.workspace", async (c) => {
    const all = await rows(c, "m.status = 'scheduled' and m.starts_at > now() - interval '30 days' and m.starts_at < now() + interval '14 days' order by m.starts_at", []);
    const now = Date.now();
    const weekAgo = now - 7 * DAY;
    const past = all.filter((m) => +m.endsAt < now);
    const decided = past.filter((m) => m.outcome);
    const held = decided.filter((m) => m.outcome !== "no_show");
    const recent = all.filter((m) => +m.createdAt >= weekAgo);
    const gaps = all.map((m) => (+m.createdAt - +m.leadCreatedAt) / DAY).filter((d) => d >= 0);
    return ok({
      upcoming: all.filter((m) => +m.endsAt >= now),
      needs: all.filter((m) => m.needs),
      outcomes: decided.sort((a, b) => +b.startsAt - +a.startsAt),
      stats: {
        bookedWeek: recent.length, heldWeek: held.filter((m) => +m.startsAt >= weekAgo).length,
        showRate: decided.length ? Math.round((held.length / decided.length) * 100) : null, noShows: decided.length - held.length,
        daysToBook: gaps.length ? Math.round((gaps.reduce((a, b) => a + b, 0) / gaps.length) * 10) / 10 : null,
      },
    });
  });
}

/** One meeting for the meeting screen, or null when it isn't this person's to see. */
export function meetingDetail(actor: Actor, meetingId: string): Promise<Result<BoardMeeting | null>> {
  return run(actor, "sales.workspace", async (c) => {
    const id = Id("That meeting no longer exists.").safeParse(meetingId);
    if (!id.success) return ok(null);
    return ok((await rows(c, "m.id = $2", [id.data]))[0] ?? null);
  });
}

const Log = z.object({
  meetingId: z.string(),
  outcome: z.enum(["went_well", "needs_follow_up", "not_a_fit", "no_show"]),
  buyer: z.enum(["interested", "too_expensive", "not_now", "wrong_fit"]).nullable().default(null),
  notes: z.string().max(2000, "Keep notes under 2,000 characters.").default(""),
});

/**
 * Records how a meeting went (only once it has started), puts it on the lead's timeline with what the buyer said, and
 * sets a next step for a no-show or a follow-up. Audited in the same transaction.
 */
export function logMeetingOutcome(actor: Actor, meta: Meta, input: z.input<typeof Log>): Promise<Result<undefined>> {
  return run(actor, "sales.workspace", async (c) => {
    await writable(c);
    const p = Log.safeParse(input);
    if (!p.success) { const i = p.error.issues[0]; return refuse(i.message, String(i.path[0])); }
    const m = (await rows(c, "m.id = $2", [Id("That meeting no longer exists.").parse(p.data.meetingId)]))[0];
    if (!m || m.status !== "scheduled") return refuse("That meeting no longer exists.");
    if (+m.startsAt > Date.now()) return refuse("You can log how it went once the meeting has started.");
    await ownLead(c, m.leadId, { forWrite: true });
    await c.q.query("update sales.meetings set outcome = $2, outcome_at = now(), outcome_by = $3, updated_at = now() where id = $1", [m.id, p.data.outcome, c.userId]);
    const label = MEETING_OUTCOME_LABEL[p.data.outcome];
    await logActivityIn(c, {
      leadId: m.leadId, kind: "meeting", held: true, outcome: p.data.buyer as Outcome | null, notes: `${m.title}: ${label}${p.data.notes.trim() ? `. ${p.data.notes.trim()}` : ""}`.slice(0, 2000),
      nextStep: p.data.outcome === "no_show" ? "Recover the no-show: propose new times" : p.data.outcome === "needs_follow_up" ? "Follow up after the meeting" : undefined,
      nextAt: p.data.outcome === "no_show" || p.data.outcome === "needs_follow_up" ? new Date(Date.now() + DAY).toISOString() : undefined,
    });
    await log(c, meta, { action: "meeting.outcome_logged", targetType: "lead", targetId: m.leadId, label: `Logged a meeting outcome: ${label}` });
    return ok(undefined, `Saved: ${label}`);
  });
}

/**
 * Emails the contact a reminder about the meeting from the person's own mailbox (with the business's footer and every
 * sending rule), then notes when. Only for a meeting that hasn't started.
 */
export async function sendMeetingReminder(actor: Actor, meta: Meta, input: { meetingId: string }): Promise<Result<{ demo: boolean }>> {
  const pre = await meetingDetail(actor, input.meetingId);
  if (!pre.ok) return pre;
  const m = pre.data;
  if (!m || m.status !== "scheduled") return { ok: false, error: "That meeting no longer exists." };
  if (+m.startsAt < Date.now()) return { ok: false, error: "That meeting has already started." };
  if (m.remindedAt && Date.now() - +m.remindedAt < DAY) return { ok: false, error: "A reminder already went out today." };
  const first = m.lead.split(/\s+/)[0];
  const body = `Hi ${first},\n\nLooking forward to “${m.title}” on ${m.when}.${m.joinUrl ? `\n\nJoin here: ${m.joinUrl}` : ""}\n\nIf the time no longer works, just reply and we’ll find another.`;
  const sent = await sendLeadEmail(actor, meta, { leadId: m.leadId, subject: `Reminder: ${m.title}`, body });
  if (!sent.ok) return sent;
  await run(actor, "sales.workspace", async (c) => {
    await c.q.query("update sales.meetings set reminded_at = now() where id = $1", [m.id]);
    return ok(undefined);
  });
  return ok(sent.data, sent.data.demo ? "Reminder ready. Demo mailbox: nothing was really sent." : "Reminder sent from your mailbox");
}
