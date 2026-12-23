/**
 * Server actions shared by the sales workspace screens from the handoff (Sales Floor, Inbox, Meetings, Conversations):
 * SMS consent, consented texts, reminders, notes and the Floor's quick actions. Each checks the sales workspace permission
 * for the actor's own business; the module checks ownership again and audits in the same transaction.
 */
"use server";
import { revalidatePath } from "next/cache";
import * as S from "@/products/launch/sales";
import * as AI from "@/platform/ai";
import { can } from "@/platform/identity/permissions";
import { partRefusal, type PartKey } from "@/platform/identity/parts";
import { requireActor, requestMeta, sessionToken } from "@/shared/security/request-context";
import * as P from "@/platform/identity/profile";

type Out = { ok: true; message: string; data?: Record<string, unknown> } | { ok: false; error: string; field?: string };
type Actor = Awaited<ReturnType<typeof requireActor>>;

async function act(fn: (a: Actor, m: S.Meta) => Promise<S.Result<unknown>>, part?: PartKey): Promise<Out> {
  const a = await requireActor("business.read_own", { signIn: "/sign-in" });
  if (!can(a, "sales.workspace", { tenantId: a.tenantId })) return { ok: false, error: "Only salespeople and the owner can do this." };
  const no = part && partRefusal(a, part);
  if (no) return { ok: false, error: no };
  const r = await fn(a, await requestMeta());
  revalidatePath("/sales", "layout");
  if (!r.ok) return r;
  return { ok: true, message: r.message, data: r.data && typeof r.data === "object" ? (r.data as Record<string, unknown>) : {} };
}

/** Records (or clears) that a lead agreed to texts: how they agreed and, if given, their words. */
export async function recordSmsConsent(i: Parameters<typeof S.recordSmsConsent>[2]) { return act((a, m) => S.recordSmsConsent(a, m, i)); }
/** Sends a text, only to someone who agreed to texts; the opt-out line is added to every text. */
export async function sendConsentedText(i: { leadId: string; body: string }) { return act((a, m) => S.sendConsentedText(a, m, i)); }
/** Sets a reminder: the lead's next step and when, shown in Follow-ups, with a note on the timeline. */
export async function setReminder(i: { leadId: string; what: string; at: string; note?: string }) {
  return act((a, m) => S.logActivity(a, m, { leadId: i.leadId, kind: "note", notes: `Reminder: ${i.what}${i.note?.trim() ? `. ${i.note.trim()}` : ""}`.slice(0, 2000), nextStep: i.what.slice(0, 200), nextAt: i.at }));
}
/** Adds a note to the lead's timeline. */
export async function addNote(i: { leadId: string; notes: string }) {
  return act(async (a, m) => (!i?.notes?.trim() ? { ok: false, error: "Write the note first.", field: "notes" } : S.logActivity(a, m, { leadId: i.leadId, kind: "note", notes: i.notes })));
}
/** Logs how a call went: what happened (the call result), the outcome tag, a summary and the next follow-up. */
export async function logCall(i: { leadId: string; callResult?: S.CallResult | null; outcome?: S.Outcome | null; notes: string; nextStep?: string; nextAt?: string | null }) {
  return act((a, m) => S.logActivity(a, m, { leadId: i.leadId, kind: "call", callResult: i.callResult ?? null, outcome: i.outcome ?? null, notes: i.notes, nextStep: i.nextStep, nextAt: i.nextAt }));
}
/** Disqualifies a lead (moves it to Lost with the reason). */
export async function disqualify(i: { leadId: string; reason: string }) { return act((a, m) => S.moveStage(a, m, { leadId: i.leadId, stage: "lost", lostReason: i.reason })); }
/** Owner: gives a lead to another seller. */
export async function assignLead(i: { leadId: string; to: string }) { return act((a, m) => S.reassignLead(a, m, i)); }
/** Marks a reply in the Inbox as dealt with, or brings it back. */
export async function markReplyDone(i: { activityId: number; done: boolean }) { return act((a, m) => S.markReplyDone(a, m, { activityId: Number(i?.activityId), done: i?.done === true }), "launch.sales.inbox"); }
/** Asks the assistant for an answer to the lead's reply; it waits as a draft (also in Autopilot's queue). */
export async function draftReply(i: { leadId: string }) { return act((a, m) => AI.draftReply(a, m, { leadId: String(i?.leadId ?? "").slice(0, 64) }), "launch.sales.inbox"); }
/** Tags what the buyer said (the outcome), from the Inbox or a meeting. It feeds the learning loop. */
export async function tagOutcome(i: { leadId: string; outcome: S.Outcome; notes?: string }) {
  return act((a, m) => S.logActivity(a, m, { leadId: i.leadId, kind: "note", outcome: i.outcome, notes: (i.notes ?? "Outcome tagged").slice(0, 2000) }));
}
/** Moves a lead to a stage (the Inbox's suggested stage). */
export async function moveLeadStage(i: { leadId: string; stage: S.Stage }) { return act((a, m) => S.moveStage(a, m, { leadId: i.leadId, stage: i.stage })); }
/** Records how a meeting went, with what the buyer said and notes. */
export async function logMeetingOutcome(i: { meetingId: string; outcome: S.MeetingOutcome; buyer?: S.Outcome | null; notes?: string }) {
  return act((a, m) => S.logMeetingOutcome(a, m, { meetingId: String(i?.meetingId ?? ""), outcome: i?.outcome, buyer: i?.buyer ?? null, notes: i?.notes ?? "" }), "launch.sales.meetings");
}
/** Emails the contact a reminder about the meeting from the person's own mailbox. */
export async function sendMeetingReminder(i: { meetingId: string }) { return act((a, m) => S.sendMeetingReminder(a, m, { meetingId: String(i?.meetingId ?? "") }), "launch.sales.meetings"); }

// ---------- Follow-up sequences (3.14, 3.15): the owner changes them; everyone in sales reads them ----------

/** Runs an owner-only sequence change; a salesperson gets a plain refusal (the module checks again on the server). */
function ownerAct(fn: (a: Actor, m: S.Meta) => Promise<S.Result<unknown>>): Promise<Out> {
  return act((a, m) => (can(a, "business.settings", { tenantId: a.tenantId }) ? fn(a, m) : Promise.resolve({ ok: false as const, error: "Only the owner can change sequences." })), "launch.sales.sequences");
}
/** Saves a sequence's steps (and its name on the demo sequencer). */
export async function saveSequence(i: { sequenceId: string; name?: string; steps: { day: number; channel: string; message: string }[] }) {
  return ownerAct((a, m) => S.saveSequence(a, m, { sequenceId: String(i?.sequenceId ?? ""), name: i?.name, steps: Array.isArray(i?.steps) ? i.steps : [] }));
}
/** Starts a new, paused sequence and returns its id. */
export async function newSequence(i: { name: string }) { return ownerAct((a, m) => S.newSequence(a, m, { name: String(i?.name ?? "") })); }
/** Turns a demo sequence on or off. */
export async function setSequenceActive(i: { sequenceId: string; active: boolean }) {
  return ownerAct((a, m) => S.setSequenceActive(a, m, { sequenceId: String(i?.sequenceId ?? ""), active: i?.active === true }));
}

// ---------- My profile (3.16): the signed-in person's own details only ----------

/** Saves the signed-in person's own details, hours, signature and notification choices. */
export async function saveMyProfile(i: Record<string, unknown>) {
  return act(async (a, m) => {
    const r = await P.saveMyProfile(a, m, i ?? {});
    return r.ok ? { ok: true as const, message: "Changes saved", data: undefined } : r;
  });
}
/** Changes the signed-in person's password and signs out their other devices. */
export async function changeMyPassword(i: { current: string; next: string }) {
  return act(async (a, m) => {
    const r = await P.changeMyPassword(a, m, { current: i?.current, next: i?.next }, await sessionToken());
    return r.ok ? { ok: true as const, message: "Password changed. Your other devices were signed out.", data: undefined } : r;
  });
}
/** Signs the person out on every other device. */
export async function signOutOtherDevices() {
  return act(async (a, m) => {
    const r = await P.signOutOtherDevices(a, m, await sessionToken());
    return { ok: true as const, message: r.ended ? `Signed out ${r.ended} other device${r.ended === 1 ? "" : "s"}` : "No other devices were signed in", data: undefined };
  });
}
