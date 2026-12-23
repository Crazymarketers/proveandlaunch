/**
 * Server actions for the sales app. Each checks the sales workspace permission for the actor's own business;
 * the module checks again, keeps salespeople to their own leads and audits in the same transaction.
 */
"use server";
import { revalidatePath } from "next/cache";
import * as S from "@/products/launch/sales";
import * as AI from "@/platform/ai";
import { can } from "@/platform/identity/permissions";
import { disconnectUserConnection } from "@/platform/integrations";
import { withTenant } from "@/shared/db/tenant";
import { partRefusal, type PartKey } from "@/platform/identity/parts";
import { requireActor, requestMeta } from "@/shared/security/request-context";

type Out = { ok: true; message: string; data?: Record<string, unknown> } | { ok: false; error: string; field?: string };
const flat = (r: S.Result<unknown>): Out => (r.ok ? { ok: true, message: r.message, data: (r.data && typeof r.data === "object" ? r.data : {}) as Record<string, unknown> } : r);

async function actor() {
  const a = await requireActor("business.read_own", { signIn: "/sign-in" });
  return can(a, "sales.workspace", { tenantId: a.tenantId }) ? a : null;
}
/**
 * Runs an action for someone who sells. `part` names the switch the action belongs to (platform/identity/parts.ts): a
 * page left open, or a call from another page, is refused here once anyone above switched it off.
 */
async function act(fn: (a: NonNullable<Awaited<ReturnType<typeof actor>>>, m: S.Meta) => Promise<S.Result<unknown>>, part?: PartKey): Promise<Out> {
  const a = await actor();
  if (!a) return { ok: false, error: "Only salespeople and the owner can do this." };
  const no = part && partRefusal(a, part);
  if (no) return { ok: false, error: no };
  const r = flat(await fn(a, await requestMeta()));
  revalidatePath("/sales", "layout");
  return r;
}

// AI sales assistant. Generating only stores a suggestion; approving logs it on the lead. Nothing is sent from here.
const lean = (r: AI.Result<AI.Suggestion>): S.Result<unknown> => (r.ok ? { ok: true, message: r.message, data: { id: r.data.id } } : r);
/** Asks the AI assistant for a call prep brief on a lead. Stored as a suggestion only. */
export async function prepareCall(i: { leadId: string }) { return act(async (a, m) => lean(await AI.prepareCall(a, m, i))); }
/** Asks the AI assistant to draft a follow-up email. A draft only; the rep approves before anything is logged. */
export async function draftFollowUp(i: { leadId: string }) { return act(async (a, m) => lean(await AI.draftFollowUp(a, m, i))); }
/** Asks the AI assistant to summarise the rep's meeting notes into a suggestion. */
export async function summarizeMeeting(i: { leadId: string; notes: string }) { return act(async (a, m) => lean(await AI.summarizeMeeting(a, m, i))); }
/**
 * Approves a follow-up draft (after the rep's edits): logs it on the lead and hands the rep a ready email. Nothing
 * is sent from here.
 */
export async function approveFollowUp(i: { suggestionId: string; subject: string; body: string }) { return act((a, m) => AI.approveFollowUp(a, m, i)); }
/** Approves a meeting summary and logs it on the lead. */
export async function approveSummary(i: Parameters<typeof AI.approveSummary>[2]) { return act((a, m) => AI.approveSummary(a, m, i)); }
/** Approves a call summary and logs it on the lead. */
export async function approveCallSummary(i: Parameters<typeof AI.approveCallSummary>[2]) { return act((a, m) => AI.approveCallSummary(a, m, i)); }
/** Throws away an AI suggestion the rep doesn't want. */
export async function rejectSuggestion(i: { suggestionId: string }) { return act((a, m) => AI.rejectSuggestion(a, m, i)); }

/** Reveals a prospect's email (costs credits, recorded in the lookup ledger). */
export async function revealContact(i: { contactId: string }) { return act((a, m) => S.revealContact(a, m, i)); }
/** Reveals a prospect's phone number, priced separately from email because providers charge more for it. */
export async function revealPhone(i: { contactId: string }) { return act((a, m) => S.revealPhone(a, m, i)); }
/** Asks whether a phone number that is still being found has come back. Charges only when a number is found. */
export async function checkPhone(i: { contactId: string }) { return act((a, m) => S.checkPhone(a, m, i)); }
/** Adds prospects to one of the rep's lists. */
export async function addToList(i: Parameters<typeof S.addToList>[2]) { return act((a, m) => S.addToList(a, m, i), "launch.sales.lists"); }
/** Turns a prospect into a lead the rep owns. */
export async function createLead(i: { contactId: string }) { return act((a, m) => S.createLead(a, m, i)); }
/** Marks a lead as opted out: it joins the shared opt-out list, so no business contacts them again. */
export async function markOptedOut(i: { leadId: string }) { return act((a, m) => S.markOptedOut(a, m, i)); }
/** Logs a call, email, meeting or note on a lead with its outcome tag (the tags feed Learning). */
export async function logActivity(i: Parameters<typeof S.logActivity>[2]) { return act((a, m) => S.logActivity(a, m, i)); }
/** Sets an open deal's forecast category and expected close date. */
export async function setForecast(i: Parameters<typeof S.setForecast>[2]) { return act((a, m) => S.setForecast(a, m, i)); }
/** Moves a lead to another pipeline stage. */
export async function moveStage(i: Parameters<typeof S.moveStage>[2]) { return act((a, m) => S.moveStage(a, m, i)); }
/** Sends an invoice from a lead through the business's own Stripe. */
export async function sendInvoice(i: Parameters<typeof S.sendInvoice>[2]) { return act((a, m) => S.sendInvoice(a, m, i)); }
/** Voids an invoice that hasn't been paid. */
export async function voidInvoice(i: { invoiceId: string }) { return act((a, m) => S.voidInvoice(a, m, i)); }
/** Gives a lead to another rep (owner or sales manager), keeping its history. */
export async function reassignLead(i: { leadId: string; to: string }) { return act((a, m) => S.reassignLead(a, m, i)); }
/**
 * Searches companies for the find-prospects screen and returns only the fields the screen shows, so no provider
 * detail reaches the browser.
 */
export async function searchCompanies(i: Parameters<typeof S.searchCompanies>[1]) {
  const a = await actor();
  if (!a) return { ok: false as const, error: "Only salespeople and the owner can do this." };
  const no = partRefusal(a, "launch.sales.prospects");
  if (no) return { ok: false as const, error: no };
  const r = await S.searchCompanies(a, i);
  return r.ok ? { ok: true as const, rows: r.data.map((c) => ({ id: c.id, name: c.name, industry: c.industry, city: c.city, staff: c.staff, why: c.signals[0]?.text ?? `${c.industry} in ${c.city}`,
    people: c.peopleFound, inList: c.inList || c.isLead })) } : r;
}
/** Looks up more people at a company now instead of waiting for the cache. */
export async function findMorePeople(i: { companyId: string }) {
  return act(async (a) => { const r = await S.companyDetail(a, i.companyId, { refresh: true }); return r.ok ? { ok: true, message: r.data ? `${r.data.people.length} people found` : "That company no longer exists.", data: undefined } : r; }, "launch.sales.prospects");
}

/** Saved signal searches. Private to the salesperson who saved them; the module checks ownership and audits. */
export async function saveSignalSearch(i: { name: string; filters: unknown; cadence: "daily" | "weekly"; companyIds: string[] }) { return act((a, m) => S.saveSignalSearch(a, m, i), "launch.sales.prospects"); }
/** Adds the companies a saved signal search found to the rep's list. */
export async function addMatchesToList(i: { searchId: string }) { return act((a, m) => S.addMatchesToList(a, m, i), "launch.sales.prospects"); }
/** Pauses or resumes one of the rep's saved signal searches. */
export async function setSignalSearchPaused(i: { searchId: string; paused: boolean }) { return act((a, m) => S.setSignalSearchPaused(a, m, i)); }
/** Deletes one of the rep's saved signal searches. */
export async function deleteSignalSearch(i: { searchId: string }) { return act((a, m) => S.deleteSignalSearch(a, m, i)); }
/** A saved search's matches, newest first. Opening them marks them seen. */
export async function openSignalSearch(i: { searchId: string }) {
  const a = await actor();
  if (!a) return { ok: false as const, error: "Only salespeople and the owner can do this." };
  const no = partRefusal(a, "launch.sales.prospects");
  if (no) return { ok: false as const, error: no };
  const r = await S.searchMatches(a, i.searchId);
  revalidatePath("/sales", "layout");
  if (!r.ok) return r;
  if (!r.data) return { ok: false as const, error: "That saved search no longer exists." };
  return { ok: true as const, name: r.data.search.name, why: r.data.search.why, rows: r.data.matches.map((c) => ({ id: c.id, name: c.name, industry: c.industry, city: c.city, staff: c.staff,
    why: c.why, people: c.peopleFound, inList: c.inList || c.isLead, isNew: c.isNew })) };
}

/** Meetings on the rep's own calendar. Free times are read live; booking, moving and cancelling tell the contact. */
export async function freeTimes(i: { leadId: string; durationMin: number; timeZone: string }) {
  const a = await actor();
  if (!a) return { ok: false as const, error: "Only salespeople and the owner can do this." };
  const no = partRefusal(a, "launch.sales.meetings");
  if (no) return { ok: false as const, error: no };
  const r = await S.freeTimes(a, i);
  return r.ok ? { ok: true as const, slots: r.data.slice(0, 60) } : r;
}
/** Books a meeting with a lead on the rep's connected calendar. */
export async function bookMeeting(i: Parameters<typeof S.bookMeeting>[2]) { return act((a, m) => S.bookMeeting(a, m, i), "launch.sales.meetings"); }
/** Moves a booked meeting to a new time on the calendar. */
export async function moveMeeting(i: Parameters<typeof S.moveMeeting>[2]) { return act((a, m) => S.moveMeeting(a, m, i), "launch.sales.meetings"); }
/** Cancels a booked meeting on the calendar. */
export async function cancelMeeting(i: { meetingId: string }) { return act((a, m) => S.cancelMeeting(a, m, i)); }
/** Disconnects the signed-in person's own calendar: the sign-in is revoked where the provider allows it, and wiped. */
export async function disconnectCalendar(i: { providerKey: string }) {
  return act(async (a) => {
    if (!["GoogleCalendar", "Microsoft365"].includes(i.providerKey)) return { ok: false, error: "That isn’t a calendar you can disconnect." };
    await withTenant({ tenantId: a.tenantId!, userId: a.userId, role: a.role as "sales" }, (q) => disconnectUserConnection(q, a, i.providerKey));
    return { ok: true, message: "Calendar disconnected. Meetings already booked stay on it.", data: undefined };
  });
}

/**
 * Email sequences. The rep sees the sending limits and the unsubscribe rule and confirms them before anyone is
 * added.
 */
export async function sequenceReadiness(i: { leadId: string; sequenceId: string }) { return act((a) => S.sequenceReadiness(a, i), "launch.sales.sequences"); }
/**
 * Starts an email sequence for one lead. `confirmed: true` is required so a sequence never starts from a stray
 * click.
 */
export async function startSequence(i: { leadId: string; sequenceId: string; confirmed: true }) { return act((a, m) => S.startSequence(a, m, i), "launch.sales.sequences"); }
/**
 * Starts an email sequence for every ready lead on a list (opted-out and do-not-contact leads are skipped by the
 * module).
 */
export async function startSequenceForList(i: { listId: string; sequenceId: string; confirmed: true }) { return act((a, m) => S.startSequenceForList(a, m, i), "launch.sales.sequences"); }
/** Pauses, resumes or removes a lead from its email sequence. With Sequences off, pausing and removing still work; resuming would send again. */
export async function changeSequence(i: { leadId: string; sequenceId: string; change: "pause" | "resume" | "remove" }) { return act((a, m) => S.changeSequence(a, m, i), i?.change === "resume" ? "launch.sales.sequences" : undefined); }
/** Says how many leads on a list are ready for a sequence and why the others aren't, before the rep starts it. */
export async function listSequenceReadiness(i: { listId: string; sequenceId: string }) { return act((a) => S.listSequenceReadiness(a, i), "launch.sales.sequences"); }

/**
 * Calls and texts. The module checks the opt-out and do-not-contact lists, the Do Not Call registry, calling
 * hours, credits and carrier registration before anything is dialled or sent.
 */
export async function startCall(i: { leadId: string }) { return act((a, m) => S.startCall(a, m, i)); }
/** Ends a call. */
export async function hangUp(i: { callId: string }) {
  const r = await act((a, m) => S.hangUp(a, m, i));
  // A demo call's transcript is ready at once: put it on the timeline and write its summary now rather than on the next scheduled run.
  if (r.ok) await afterCall();
  return r;
}
/** The live state of a call for the call panel, polled while it rings and runs. */
export async function callStatus(i: { callId: string }) {
  const a = await actor();
  if (!a) return { ok: false as const, error: "Only salespeople and the owner can do this." };
  const r = await S.callStatus(a, i.callId);
  return r.ok ? { ok: true as const, call: r.data } : r;
}
/** The transcript of a call, for the rep who placed it or the owner (decrypted for this request only, audited). */
export async function callTranscript(i: { callId: string }) { return act((a, m) => S.callTranscript(a, m, i)); }
/** Sends a text to a lead after the opt-out, quiet hours, registration and credit checks. */
export async function sendText(i: { leadId: string; body: string }) { return act((a, m) => S.sendText(a, m, i)); }

async function afterCall() {
  try {
    const { dispatchEvents } = await import("@/shared/events/consume");
    await dispatchEvents(50);
    await AI.runCallSummaries(3);
    await dispatchEvents(20);
  } catch (e) { console.warn(JSON.stringify({ level: "warn", msg: "after-call work deferred to the scheduler", error: (e as Error).message.slice(0, 200) })); }
}
