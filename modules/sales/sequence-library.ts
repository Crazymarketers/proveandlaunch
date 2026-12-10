/**
 * Follow-up sequences (handoff screens 3.14 and 3.15): the library of the business's sequences with their numbers,
 * every enrolment, and the step editor. Sequences live in the business's own email sequencer (integrations module);
 * with none connected, the demo sequencer keeps each business's own demo sequences so the editor can be tried.
 *
 * Everyone in sales sees the library. Only the owner changes steps, starts a sequence or switches one on or off
 * (permission "business.settings", checked here on the server and by row-level security on the demo copies).
 * A salesperson's numbers and enrolments cover only their own leads.
 */

import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { outreach, ProviderError, ProviderUnavailable, OutreachRefused, STEP_LIMITS, type OutreachStatus, type SequenceStep, type StepEditing } from "@/modules/integrations";
import { log, ok, read, run, writable, type Ctx, type Meta, type Result } from "./common";
import { guarded, STATUS_LABEL } from "./sequences";

/** Words for each step channel. */
export const CHANNEL_LABEL: Record<SequenceStep["channel"], string> = { email: "Email", call: "Call", text: "Text message" };
/** What always stops a sequence for a person (the sequencer and our webhooks enforce these; nobody can switch them off). */
export const STOP_RULES = [
  ["They reply", "Any reply stops the sequence and lands in the Inbox."],
  ["A meeting is booked", "Booking a meeting stops the sequence for that person."],
  ["They opt out or bounce", "An unsubscribe, a STOP or a bounce blocks them from every sequence."],
] as const;

/** One sequence in the library. Rates are whole percentages of the people enrolled, or null with nobody enrolled yet. */
export type LibraryRow = {
  id: string; name: string; active: boolean; steps: number | null; channels: string | null;
  enrolled: number; sending: number; replyRate: number | null; meetingRate: number | null; optOutRate: number | null;
};
/** One person's enrolment, as the Enrollments tab shows it. */
export type EnrolmentRow = { leadId: string; lead: string; company: string; sequenceId: string; sequence: string; status: string; label: string; startedAt: string; lastEventAt: string | null };
/** The library screen. */
export type Library = { status: OutreachStatus; editing: StepEditing | null; canEdit: boolean; rows: LibraryRow[]; enrolments: EnrolmentRow[]; unreachable: boolean; mine: boolean };
/** The editor screen. */
export type SequenceEditor = { id: string; name: string; active: boolean; editing: StepEditing; canEdit: boolean; steps: SequenceStep[] | null; stats: LibraryRow; limits: typeof STEP_LIMITS };

const pct = (n: number, of: number) => (of ? Math.round((100 * n) / of) : null);
const providerDown = (e: unknown) => e instanceof ProviderUnavailable || e instanceof OutreachRefused || e instanceof ProviderError;

/** Enrolments on leads this person can see, with names, plus the first meeting booked on each of those leads. */
async function visibleEnrolments(c: Ctx) {
  const all = await outreach.allEnrolments(c.q);
  if (!all.length) return { list: [] as EnrolmentRow[], meetings: new Map<string, Date>() };
  const ids = [...new Set(all.map((e) => e.leadId))];
  const leads = new Map((await c.q.query<{ id: string; name: string; company: string }>(
    `select l.id, ct.name, co.name company from sales.leads l join sales.contacts ct on ct.id = l.contact_id join sales.companies co on co.id = l.company_id
     where l.tenant_id = $1 and l.id = any($2::uuid[]) and ($3 or l.owner_id = $4)`, [c.tenantId, ids, c.seesTeam, c.userId])).rows.map((r) => [r.id, r]));
  const meetings = new Map((await c.q.query<{ lead_id: string; first: Date }>(
    "select lead_id, min(created_at) first from sales.meetings where tenant_id = $1 and lead_id = any($2::uuid[]) group by lead_id", [c.tenantId, [...leads.keys()]])).rows.map((r) => [r.lead_id, r.first]));
  const list = all.filter((e) => leads.has(e.leadId)).map((e) => {
    const l = leads.get(e.leadId)!;
    return { leadId: e.leadId, lead: l.name, company: l.company, sequenceId: e.sequenceId, sequence: e.sequenceName, status: e.status, label: STATUS_LABEL[e.status],
      startedAt: e.startedAt.toISOString(), lastEventAt: e.lastEventAt?.toISOString() ?? null };
  });
  return { list, meetings };
}

/** A sequence's numbers from the enrolments this person can see. */
function statsFor(s: { id: string; name: string; active: boolean }, steps: SequenceStep[] | null, list: EnrolmentRow[], meetings: Map<string, Date>): LibraryRow {
  const mine = list.filter((e) => e.sequenceId === s.id);
  const met = mine.filter((e) => { const m = meetings.get(e.leadId); return !!m && +m >= +new Date(e.startedAt); }).length;
  return {
    id: s.id, name: s.name, active: s.active, steps: steps?.length ?? null,
    channels: steps ? [...new Set(steps.map((x) => CHANNEL_LABEL[x.channel]))].join(" · ") : null,
    enrolled: mine.length, sending: mine.filter((e) => e.status === "active").length,
    replyRate: pct(mine.filter((e) => e.status === "replied").length, mine.length), meetingRate: pct(met, mine.length),
    optOutRate: pct(mine.filter((e) => e.status === "unsubscribed").length, mine.length),
  };
}

/** The library: each sequence with its steps and numbers, and every enrolment this person can see. */
export function sequenceLibrary(actor: Actor): Promise<Result<Library>> {
  return read(actor, async (c) => {
    const status = await outreach.status(c.q);
    const { list, meetings } = await visibleEnrolments(c);
    const base = { status, enrolments: list, mine: !c.seesTeam };
    if (status.mode === "none") return { ...base, editing: null, canEdit: false, rows: [], unreachable: false };
    try {
      const editing = await outreach.stepEditing(c.q);
      const seqs = (await outreach.sequences(c.q)).slice(0, 50);
      const rows: LibraryRow[] = [];
      for (const s of seqs) {
        let steps: SequenceStep[] | null = null;
        if (editing !== "none") try { steps = (await outreach.sequenceSteps(c.q, s.id)).steps; } catch (e) { if (!providerDown(e)) throw e; }
        rows.push(statsFor(s, steps, list, meetings));
      }
      return { ...base, editing, canEdit: c.isOwner && editing !== "none", rows, unreachable: false };
    } catch (e) {
      if (!providerDown(e)) throw e;
      return { ...base, editing: null, canEdit: false, rows: [], unreachable: true };
    }
  });
}

/** The editor for one sequence, or null when it doesn't exist (or sequences aren't connected). */
export function sequenceEditor(actor: Actor, sequenceId: string): Promise<Result<SequenceEditor | null>> {
  return read(actor, async (c) => {
    const id = z.string().min(1).max(200).safeParse(sequenceId);
    if (!id.success) return null;
    if ((await outreach.status(c.q)).mode === "none") return null;
    const s = (await outreach.sequences(c.q)).find((x) => x.id === id.data);
    if (!s) return null;
    const { editing, steps } = await outreach.sequenceSteps(c.q, s.id);
    const { list, meetings } = await visibleEnrolments(c);
    return { id: s.id, name: s.name, active: s.active, editing, canEdit: c.isOwner && editing !== "none", steps, stats: statsFor(s, steps, list, meetings), limits: STEP_LIMITS };
  });
}

const Step = z.object({ day: z.number().int(), channel: z.enum(["email", "call", "text"]), message: z.string().max(STEP_LIMITS.maxChars + 200) });
const SaveInput = z.object({
  sequenceId: z.string().min(1, "Pick a sequence.").max(200),
  name: z.string().trim().min(1, "Give the sequence a name.").max(STEP_LIMITS.maxName, `Keep the name under ${STEP_LIMITS.maxName} characters.`).optional(),
  steps: z.array(Step).max(STEP_LIMITS.maxSteps, `A sequence can have at most ${STEP_LIMITS.maxSteps} steps.`),
});

/** Saves a sequence's steps (and its name on the demo sequencer). Owner only; checked, written to the sequencer and audited. */
export function saveSequence(actor: Actor, meta: Meta, input: unknown): Promise<Result<null>> {
  return run(actor, "business.settings", async (c) => {
    const p = SaveInput.parse(input);
    await writable(c);
    await guarded(() => outreach.saveSequenceSteps(c.q, { sequenceId: p.sequenceId, steps: p.steps, name: p.name, userId: c.userId }));
    await log(c, meta, { action: "sequence.steps_saved", targetType: "sequence", targetId: p.sequenceId, label: `${p.name ?? p.sequenceId} · ${p.steps.length} step${p.steps.length === 1 ? "" : "s"}` });
    return ok(null, "Sequence saved");
  });
}

/** Starts a new sequence (paused, one email step). Owner only; audited. Returns its id for the editor. */
export function newSequence(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string }>> {
  return run(actor, "business.settings", async (c) => {
    const p = z.object({ name: z.string().trim().min(1, "Give the sequence a name.").max(STEP_LIMITS.maxName, `Keep the name under ${STEP_LIMITS.maxName} characters.`) }).parse(input);
    await writable(c);
    const s = await guarded(() => outreach.createSequence(c.q, { name: p.name, userId: c.userId }));
    await log(c, meta, { action: "sequence.created", targetType: "sequence", targetId: s.id, label: s.name });
    return ok({ id: s.id }, "Sequence started. Add its steps, then turn it on.");
  });
}

/** Turns a demo-sequencer sequence on or off. Owner only; audited. */
export function setSequenceActive(actor: Actor, meta: Meta, input: unknown): Promise<Result<null>> {
  return run(actor, "business.settings", async (c) => {
    const p = z.object({ sequenceId: z.string().min(1).max(200), active: z.boolean() }).parse(input);
    await writable(c);
    await guarded(() => outreach.setDemoSequenceActive(c.q, { sequenceId: p.sequenceId, active: p.active, userId: c.userId }));
    await log(c, meta, { action: p.active ? "sequence.turned_on" : "sequence.paused", targetType: "sequence", targetId: p.sequenceId, label: p.sequenceId });
    return ok(null, p.active ? "Sequence on" : "Sequence paused");
  });
}
