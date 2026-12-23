/**
 * Leads and pipeline: creating a lead from a contact, stages, outcome tags, notes, next steps and the lead page. A
 * salesperson works their own leads; the owner sees and works everyone's.
 */

import "server-only";
import { z } from "zod";
import { sells, type Actor } from "@/platform/identity";
import { listPeople, userNames } from "@/platform/identity";
import { publish } from "@/shared/events/outbox";
import { isOptedOut, recordOptOut } from "@/platform/privacy";
import { Id, log, ok, read, refuse, run, type Ctx, type Meta, type Result, writable } from "./common";
import * as R from "./repo";
import { toE164 } from "./phone";
import { CALL_RESULTS, FORECASTS, OUTCOMES, STAGES, type CallResult, type Forecast, type LeadRow, type Outcome, type Stage } from "./repo";
import { bookedSince, meetingsForLead, upcoming } from "./meetings";

export { CALL_RESULTS, FORECASTS, OUTCOMES, STAGES, type CallResult, type Forecast, type Outcome, type Stage };

/** Labels as drawn. Outcome tags are the four from the brief. */
export const OUTCOME_LABEL: Record<Outcome, string> = { interested: "Interested", too_expensive: "Too expensive", not_now: "Not now", wrong_fit: "Wrong fit" };
/** How each call result is shown, in the salesperson's words. */
export const CALL_RESULT_LABEL: Record<CallResult, string> = {
  reached: "Spoke to them", voicemail: "Left a voicemail", no_answer: "No answer", gatekeeper: "Got a gatekeeper",
  wrong_person: "Wrong person", bad_number: "Bad number", do_not_call: "Asked not to be called",
};
/** Results where nobody useful was reached: an attempt, not a conversation, so the lead isn't "contacted" yet. */
const NOT_REACHED: ReadonlySet<CallResult> = new Set(["voicemail", "no_answer", "gatekeeper", "wrong_person", "bad_number"]);
/** How each forecast category is shown. */
export const FORECAST_LABEL: Record<Forecast, string> = { pipeline: "Pipeline", best_case: "Best case", commit: "Commit", omitted: "Omitted" };
/**
 * Minutes an inbound lead may wait for a first call, email or text before the dashboard flags it. Five minutes is the
 * figure sales teams work to (docs/industry/sales/RULES.md): the chance of reaching an inbound lead falls fast after it.
 */
export const SPEED_TO_LEAD_MINUTES = 5;
/** How each pipeline stage is shown. */
export const STAGE_LABEL: Record<Stage, string> = { new: "New", contacted: "Contacted", meeting: "Meeting booked", proposal: "Proposal sent", won: "Won", lost: "Lost" };
/** How each activity kind is shown. */
export const KIND_LABEL: Record<string, string> = { call: "Call", email: "Email", meeting: "Meeting", text: "Text", note: "Note", stage: "Stage change", sequence: "Email sequence", invoice: "Invoice" };

/** A salesperson works their own leads; the owner sees and works everyone's. */
export async function ownLead(c: Ctx, leadId: string, opts: { forWrite?: boolean } = {}): Promise<LeadRow | null> {
  const id = Id("That lead no longer exists.").safeParse(leadId);
  if (!id.success) return opts.forWrite ? refuse("That lead no longer exists.") : null;
  const l = await R.getLead(c.q, c.tenantId, id.data);
  if (!l) return opts.forWrite ? refuse("That lead no longer exists.") : null;
  if (!c.seesTeam && l.ownerId !== c.userId) return opts.forWrite ? refuse("That lead isn’t yours.") : null;
  return l;
}

/** Makes a lead from a prospect contact, owned by the rep (sales.workspace). A person from an approved research list carries that experiment. */
export function createLead(actor: Actor, meta: Meta, input: { contactId: string; source?: string }): Promise<Result<{ leadId: string }>> {
  return run(actor, "sales.workspace", async (c) => {
    await writable(c);
    const id = Id("That person isn’t in your prospects.").parse(input.contactId);
    const p = await R.getContact(c.q, c.tenantId, id);
    if (!p) return refuse("That person isn’t in your prospects.");
    if (await R.contactHasLead(c.q, p.id)) refuse("This person is already a lead.");
    // A person from an approved research list carries that experiment, so what happens next can be learned from.
    const experimentId = await R.experimentForContact(c.q, c.tenantId, p.id, p.companyId);
    const source = experimentId ? "research" : ["search", "ads", "idea", "owner"].includes(input.source ?? "") ? input.source! : "search";
    const leadId = await R.createLead(c.q, c.tenantId, { contactId: p.id, companyId: p.companyId, ownerId: c.userId, source, experimentId });
    await publish(c.q, { type: "lead.created", payload: { leadId, source } });
    await log(c, meta, { action: "lead.created", targetType: "lead", targetId: leadId, label: `Added ${p.name} as a lead` });
    return ok({ leadId }, `${p.name} is now one of your leads`);
  });
}

const Activity = z.object({
  leadId: z.string(),
  kind: z.enum(["call", "email", "meeting", "text", "note"], { message: "Pick what you did." }),
  outcome: z.enum(OUTCOMES, { message: "Pick an outcome from the list." }).optional().nullable(),
  callResult: z.enum(CALL_RESULTS, { message: "Pick a call result from the list." }).optional().nullable(),
  notes: z.string().max(2000, "Keep notes under 2,000 characters.").default(""),
  nextStep: z.string().trim().max(200, "Keep the next step under 200 characters.").optional(),
  nextAt: z.string().datetime({ offset: true, message: "Pick a date and time." }).optional().nullable(),
  /** Set when recording how a past meeting went: its next date is a follow-up, not a new booking. */
  held: z.boolean().optional(),
});

const ORDER: Stage[] = ["new", "contacted", "meeting", "proposal"];
const forward = (from: Stage, to: Stage) => ORDER.indexOf(to) > ORDER.indexOf(from) && ORDER.includes(from);

/** Logs a call, email, meeting, text or note, with an optional outcome tag and next step. */
export function logActivity(actor: Actor, meta: Meta, input: z.input<typeof Activity>): Promise<Result<undefined>> {
  return run(actor, "sales.workspace", async (c) => {
    await writable(c);
    const message = await applyActivity(c, input);
    // The result codes that change who may be called are acted on at once, in the same transaction as the call log,
    // so "do not call" never depends on someone remembering to open the lead afterwards.
    if (input.kind === "call" && input.callResult === "do_not_call") return ok(undefined, await optOutLead(c, meta, input.leadId));
    if (input.kind === "call" && input.callResult === "bad_number") await badNumber(c, meta, input.leadId);
    return ok(undefined, message);
  });
}

/**
 * The same, inside the caller's transaction, for another module acting for this person (the assistant logging an
 * approved follow-up or meeting summary). The caller has checked the sales workspace permission; ownership is checked here.
 */
export function logActivityIn(c: Ctx, input: z.input<typeof Activity>): Promise<string> {
  return applyActivity(c, input);
}

async function applyActivity(c: Ctx, input: z.input<typeof Activity>): Promise<string> {
  const a = Activity.parse(input);
  if (a.notes.length > 2000) refuse("Keep notes under 2,000 characters.", "notes");
  if (a.callResult && a.kind !== "call") refuse("Only calls have a call result.", "callResult");
  const l = (await ownLead(c, a.leadId, { forWrite: true }))!;
  const outcome = a.outcome ?? null;
  const callResult = a.callResult ?? null;
  await R.addActivity(c.q, c.tenantId, { leadId: l.id, userId: c.userId, kind: a.kind, outcome, notes: a.notes.trim(), callResult });
  // A voicemail or a gatekeeper is an attempt, not contact: the lead stays New so the attempt count stays honest.
  const attemptOnly = callResult !== null && NOT_REACHED.has(callResult);
  const next: Stage | undefined = a.kind === "meeting" && forward(l.stage, "meeting") ? "meeting" : a.kind !== "note" && l.stage === "new" && !attemptOnly ? "contacted" : undefined;
  await R.updateLead(c.q, c.tenantId, l.id, { stage: next, lastOutcome: outcome ?? undefined, nextStep: a.nextStep, nextAt: a.nextAt === undefined ? undefined : a.nextAt ? new Date(a.nextAt) : null });
  if (next && next !== l.stage) await publish(c.q, { type: "lead.stage_changed", payload: { leadId: l.id, from: l.stage, to: next } });
  if (a.kind === "call") await publish(c.q, { type: "call.logged", payload: { leadId: l.id, outcome: outcome ?? "none", ...(callResult ? { result: callResult } : {}) } });
  // Learning counts meeting.booked as a good result, so a no-show with a follow-up date must not publish one.
  if (a.kind === "meeting" && a.nextAt && !a.held) await publish(c.q, { type: "meeting.booked", payload: { leadId: l.id, meetingId: `${l.id}:${a.nextAt}`, at: a.nextAt } });
  if (outcome) await publish(c.q, { type: "outcome.tagged", payload: { leadId: l.id, tag: outcome } });
  const tags = [callResult ? CALL_RESULT_LABEL[callResult] : null, outcome ? OUTCOME_LABEL[outcome] : null].filter(Boolean);
  return [`${KIND_LABEL[a.kind]} logged`, ...tags].join(" · ");
}

const Move = z.object({
  leadId: z.string(),
  stage: z.enum(STAGES, { message: "Pick a stage." }),
  value: z.number().min(0, "Enter the deal value.").max(1_000_000_000).optional(),
  lostReason: z.string().trim().max(200).optional(),
});

/**
 * Moves a lead to a stage. Won and lost are audited and published; a loss needs a reason. Correcting the value or the
 * reason of a deal that is already closed publishes nothing: the learning loop counts every deal.won as another win.
 */
export function moveStage(actor: Actor, meta: Meta, input: z.input<typeof Move>): Promise<Result<undefined>> {
  return run(actor, "sales.workspace", async (c) => {
    await writable(c);
    const m = Move.parse(input);
    const l = (await ownLead(c, m.leadId, { forWrite: true }))!;
    if (m.stage === "lost" && !m.lostReason) refuse("Say why it was lost.", "lostReason");
    if (m.stage === l.stage && m.value === undefined) return ok(undefined, `Already ${STAGE_LABEL[m.stage]}`);
    const valueCents = m.value !== undefined ? Math.round(m.value * 100) : undefined;
    await R.updateLead(c.q, c.tenantId, l.id, { stage: m.stage, valueCents, lostReason: m.stage === "lost" ? m.lostReason! : null });
    await R.addActivity(c.q, c.tenantId, { leadId: l.id, userId: c.userId, kind: "stage", outcome: null, notes: `${STAGE_LABEL[l.stage]} → ${STAGE_LABEL[m.stage]}${m.lostReason ? `: ${m.lostReason}` : ""}` });
    if (m.stage !== l.stage) {
      await publish(c.q, { type: "lead.stage_changed", payload: { leadId: l.id, from: l.stage, to: m.stage } });
      if (m.stage === "won") await publish(c.q, { type: "deal.won", payload: { dealId: l.id, value: (valueCents ?? l.valueCents) / 100 } });
      if (m.stage === "lost") await publish(c.q, { type: "deal.lost", payload: { dealId: l.id, reason: m.lostReason! } });
    }
    await log(c, meta, { action: "lead.stage_changed", targetType: "lead", targetId: l.id, label: `Moved ${l.name} to ${STAGE_LABEL[m.stage]}`,
      field: "Stage", before: STAGE_LABEL[l.stage], after: STAGE_LABEL[m.stage] });
    return ok(undefined, `${l.name} moved to ${STAGE_LABEL[m.stage]}`);
  });
}

const ForecastIn = z.object({
  leadId: z.string(),
  forecast: z.enum(FORECASTS, { message: "Pick a forecast category." }).nullable(),
  closeOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a date.").nullable().optional(),
});

/**
 * Sets an open deal's forecast category and expected close date (finding IND-009). The salesperson who owns the lead
 * (or the owner) decides it; it's noted on the timeline so a change of call is visible later.
 */
export function setForecast(actor: Actor, meta: Meta, input: z.input<typeof ForecastIn>): Promise<Result<undefined>> {
  return run(actor, "sales.workspace", async (c) => {
    await writable(c);
    const f = ForecastIn.parse(input);
    const l = (await ownLead(c, f.leadId, { forWrite: true }))!;
    if (l.stage === "won" || l.stage === "lost") refuse("This deal is closed, so it’s no longer forecast.");
    const closeOn = f.closeOn ?? null;
    // Compared as YYYY-MM-DD strings in UTC: a day's grace either side of midnight is fine for a forecast date.
    if (closeOn && (Number.isNaN(Date.parse(closeOn)) || closeOn < new Date(Date.now() - 86400000).toISOString().slice(0, 10))) refuse("Pick today or a later date.", "closeOn");
    await R.updateLead(c.q, c.tenantId, l.id, { forecast: f.forecast, closeOn });
    const label = [f.forecast ? `Forecast: ${FORECAST_LABEL[f.forecast]}` : "Forecast cleared", closeOn ? `closing ${closeOn}` : ""].filter(Boolean).join(", ");
    await R.addActivity(c.q, c.tenantId, { leadId: l.id, userId: c.userId, kind: "note", outcome: null, notes: label });
    return ok(undefined, label);
  });
}

/** Owner only: hands one lead to someone else on the team (rep continuity). */
export function reassignLead(actor: Actor, meta: Meta, input: { leadId: string; to: string }): Promise<Result<undefined>> {
  return run(actor, "team.manage", async (c) => {
    await writable(c);
    const l = (await ownLead(c, input.leadId, { forWrite: true }))!;
    const to = Id("Pick someone on your team.").parse(input.to);
    // Only someone who can hold leads: an active owner or salesperson in this business (never marketing or a removed person).
    const holders = (await listPeople(c.q, c.tenantId)).filter((u) => u.status === "active" && sells(u));
    if (!holders.some((u) => u.id === to)) refuse("Pick someone on your team.");
    const names = await userNames(c.q, [to, l.ownerId]);
    await R.updateLead(c.q, c.tenantId, l.id, { ownerId: to });
    await log(c, meta, { action: "lead.reassigned", targetType: "lead", targetId: l.id, label: `Gave ${l.name} to ${names.get(to)}`, field: "Owner", before: names.get(l.ownerId) ?? "—", after: names.get(to)! });
    return ok(undefined, `${l.name} now belongs to ${names.get(to)}`);
  });
}

// ---------- Reads ----------

/** People who can hold leads: active owners and salespeople. */
export function sellers(actor: Actor) {
  return read(actor, async (c) => (await listPeople(c.q, c.tenantId)).filter((u) => u.status === "active" && sells(u)).map((u) => ({ id: u.id, name: u.name })));
}

/** The pipeline board: leads by stage. */
export function pipeline(actor: Actor) {
  return read(actor, async (c) => {
    const leads = await R.leads(c.q, c.tenantId, c.seesTeam ? null : c.userId);
    const owners = c.seesTeam ? await userNames(c.q, [...new Set(leads.map((l) => l.ownerId))]) : new Map<string, string>();
    return { leads: leads.map((l) => ({ ...l, ownerName: owners.get(l.ownerId) ?? null })), stages: STAGES.map((s) => ({ key: s, label: STAGE_LABEL[s] })) };
  });
}

/** Everything the lead page shows: lead, company, activity, meetings and next step. */
export function leadDetail(actor: Actor, leadId: string) {
  return read(actor, async (c) => {
    const lead = await ownLead(c, leadId);
    if (!lead) return null;
    const activity = await R.activityFor(c.q, c.tenantId, lead.id);
    const names = await userNames(c.q, [lead.ownerId, ...activity.flatMap((a) => (a.userId ? [a.userId] : []))]);
    const found = await R.getCompany(c.q, c.tenantId, lead.companyId);
    const company = found && R.publicCompany(found);
    const optedOut = await isOptedOut(c.q, { email: lead.email, phone: lead.phone });
    const meetings = await meetingsForLead(c.q, c.tenantId, lead.id);
    return { lead, company, optedOut, meetings, ownerName: names.get(lead.ownerId) ?? "—", activity: activity.map((a) => ({ ...a, by: a.userId ? names.get(a.userId) ?? "—" : "Automatic" })) };
  });
}

/** The first moment of this month, in the server's time (UTC). */
const startOfMonth = (now = new Date()) => new Date(now.getFullYear(), now.getMonth(), 1);

/** Pipeline totals for one person or the team: what's open, each stage in count and money, and this month's wins and calls. */
export type PipelineSummary = {
  total: number; open: R.Sum; wonThisMonth: R.Sum; callsThisMonth: number; stages: ({ key: Stage; label: string } & R.Sum)[];
};
/**
 * The figures at the top of the owner's home. A salesperson gets their own; the owner and sales managers get the
 * team's. Added up in SQL, because the screens' lead lists stop at a few hundred rows and a total from one would be short.
 */
export function pipelineSummary(actor: Actor): Promise<Result<PipelineSummary>> {
  return read(actor, async (c) => {
    const who = c.seesTeam ? null : c.userId;
    const since = startOfMonth();
    const t = await R.pipelineTotals(c.q, c.tenantId, who, since);
    const calls = await R.activityCounts(c.q, c.tenantId, who, since);
    return { total: t.stages.reduce((n, s) => n + s.count, 0), open: t.open, wonThisMonth: t.won, callsThisMonth: calls.filter((x) => x.kind === "call").reduce((n, x) => n + x.n, 0),
      stages: t.stages.map((s) => ({ ...s, label: STAGE_LABEL[s.key] })) };
  });
}

/** My dashboard: today's follow-ups, this month's results and outcome tags. The owner sees the whole team. */
export function dashboard(actor: Actor) {
  return read(actor, async (c) => {
    const who = c.seesTeam ? null : c.userId;
    const now = new Date();
    const monthStart = startOfMonth(now);
    const endOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const totals = await R.pipelineTotals(c.q, c.tenantId, who, monthStart);
    const counts = await R.activityCounts(c.q, c.tenantId, who, monthStart);
    const outcomes = Object.fromEntries(OUTCOMES.map((o) => [o, counts.filter((x) => x.outcome === o).reduce((a, x) => a + x.n, 0)])) as Record<Outcome, number>;
    const kinds = (k: string) => counts.filter((x) => x.kind === k).reduce((a, x) => a + x.n, 0);
    const slow = await R.untouchedInbound(c.q, c.tenantId, who, new Date(now.getTime() - SPEED_TO_LEAD_MINUTES * 60_000));
    return {
      forecast: totals.forecast,
      slowToLead: slow.map((l) => ({ ...l, waitingMinutes: Math.floor((now.getTime() - l.createdAt.getTime()) / 60_000) })),
      open: totals.open.count,
      byStage: totals.stages.map((s) => ({ key: s.key, label: STAGE_LABEL[s.key], count: s.count })),
      won: totals.won,
      calls: kinds("call"), meetings: kinds("meeting"), emails: kinds("email"),
      outcomes,
      due: await R.dueCounts(c.q, c.tenantId, who, endOfDay),
      dueToday: await R.dueLeads(c.q, c.tenantId, who, endOfDay, 8),
      untouched: await R.newLeads(c.q, c.tenantId, who, 5),
      recent: await R.recentActivity(c.q, c.tenantId, who, 8),
      upcomingMeetings: await upcoming(c.q, c.tenantId, who, 7, 8),
      meetingsBooked: await bookedSince(c.q, c.tenantId, who, monthStart),
    };
  });
}

/** Owner's Sales page: each seller's accounts, open deals and wins, what buyers say, and every deal. */
export function teamSales(actor: Actor) {
  return run(actor, "business.settings", async (c) => {
    const all = await R.leads(c.q, c.tenantId, null, 2000);
    // Each seller's figures come from every lead, not from the 2,000 newest the deals table shows.
    const totals = await R.sellerTotals(c.q, c.tenantId);
    const people = (await listPeople(c.q, c.tenantId)).filter((u) => u.status === "active" && sells(u));
    const names = new Map(people.map((u) => [u.id, u.name]));
    for (const id of await userNames(c.q, [...totals.keys()]).then((m) => [...m])) names.set(id[0], id[1]);
    const ids = [...new Set([...people.map((p) => p.id), ...totals.keys()])];
    const counts = await R.activityCounts(c.q, c.tenantId, null, new Date(Date.now() - 90 * 86400000));
    return ok({
      team: ids.map((id) => {
        return { id, name: names.get(id) ?? "—", ...(totals.get(id) ?? { accounts: 0, open: 0, openValueCents: 0, won: 0 }) };
      }).filter((r) => r.accounts > 0 || people.some((p) => p.id === r.id && p.id !== c.userId)),
      tags: OUTCOMES.map((o) => ({ key: o, label: OUTCOME_LABEL[o], count: counts.filter((x) => x.outcome === o).reduce((a, x) => a + x.n, 0) })),
      deals: all.map((l) => ({ id: l.id, name: l.name, company: l.company, owner: names.get(l.ownerId) ?? "—", ownerId: l.ownerId, stage: l.stage, stageLabel: STAGE_LABEL[l.stage],
        next: l.nextAt, valueCents: l.valueCents })),
    });
  });
}

/**
 * The person asked not to be contacted. Adds them to the shared opt-out list (every business on ProveAndLaunch, as the
 * Rulebook requires) and this business's do-not-contact list, and closes the lead as lost. Only platform staff can undo it.
 */
export function markOptedOut(actor: Actor, meta: Meta, input: { leadId: string }): Promise<Result<undefined>> {
  return run(actor, "sales.workspace", async (c) => {
    const l = (await ownLead(c, input.leadId, { forWrite: true }))!;
    if (!l.email && !l.phone) refuse("Reveal their email or phone first, so there’s something to block.");
    // Already done only when every address we hold is on the list; one of two would leave the other open.
    const listed = async (p: { email?: string | null; phone?: string | null }) => !(p.email ?? p.phone) || await isOptedOut(c.q, p);
    if (await listed({ email: l.email }) && await listed({ phone: l.phone })) return ok(undefined, `${l.name} is already on the opt-out list.`);
    return ok(undefined, await optOutLead(c, meta, l.id));
  });
}

/**
 * Puts a lead on the shared opt-out list and this business's do-not-contact list, closes it as lost and audits it, in the
 * caller's transaction. Shared by the "opted out" button and the "do not call" call result so both do exactly the same.
 */
async function optOutLead(c: Ctx, meta: Meta, leadId: string): Promise<string> {
  const l = (await ownLead(c, leadId, { forWrite: true }))!;
  const added = await recordOptOut(c.q, { email: l.email, phone: l.phone, note: "Marked on a lead" });
  if (l.email) await R.addSuppression(c.q, c.tenantId, l.email.toLowerCase(), "Opted out", c.userId);
  const phone = toE164(l.phone);
  if (phone) await R.addSuppression(c.q, c.tenantId, phone, "Opted out", c.userId);
  await R.addActivity(c.q, c.tenantId, { leadId: l.id, userId: c.userId, kind: "note", outcome: null, notes: "Asked not to be contacted. Added to the opt-out list." });
  if (l.stage !== "won") await R.updateLead(c.q, c.tenantId, l.id, { stage: "lost", lostReason: "Opted out", nextStep: "", nextAt: null });
  await publish(c.q, { type: "privacy.opted_out", payload: { source: "business", added } });
  await log(c, meta, { action: "lead.opted_out", targetType: "lead", targetId: l.id, label: `Marked ${l.name} as opted out` });
  return `${l.name} won’t be contacted again`;
}

/**
 * A number that doesn't work (disconnected, fax, wrong line) goes on this business's do-not-contact list so nobody
 * dials it again. Not the shared opt-out list: nobody asked to be left alone, and the person may be reachable another way.
 */
async function badNumber(c: Ctx, meta: Meta, leadId: string): Promise<void> {
  const l = (await ownLead(c, leadId, { forWrite: true }))!;
  const phone = toE164(l.phone);
  if (!phone) return;
  await R.addSuppression(c.q, c.tenantId, phone, "Bad number", c.userId);
  await log(c, meta, { action: "lead.bad_number", targetType: "lead", targetId: l.id, label: `Marked ${l.name}’s number as bad` });
}
