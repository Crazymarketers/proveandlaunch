import "server-only";
import { z } from "zod";
import { isSeller, type Actor } from "@/modules/identity/permissions";
import { listPeople, userNames } from "@/modules/identity/directory";
import { publish } from "@/shared/events/outbox";
import { Id, log, ok, read, refuse, run, type Ctx, type Meta, type Result } from "./common";
import * as R from "./repo";
import { OUTCOMES, STAGES, type LeadRow, type Outcome, type Stage } from "./repo";

export { OUTCOMES, STAGES, type Outcome, type Stage };

/** Labels as drawn. Outcome tags are the four from the brief. */
export const OUTCOME_LABEL: Record<Outcome, string> = { interested: "Interested", too_expensive: "Too expensive", not_now: "Not now", wrong_fit: "Wrong fit" };
export const STAGE_LABEL: Record<Stage, string> = { new: "New", contacted: "Contacted", meeting: "Meeting booked", proposal: "Proposal sent", won: "Won", lost: "Lost" };
export const KIND_LABEL: Record<string, string> = { call: "Call", email: "Email", meeting: "Meeting", text: "Text", note: "Note", stage: "Stage change" };

/** A salesperson works their own leads; the owner sees and works everyone's. */
async function ownLead(c: Ctx, leadId: string, opts: { forWrite?: boolean } = {}): Promise<LeadRow | null> {
  const id = Id("That lead no longer exists.").safeParse(leadId);
  if (!id.success) return opts.forWrite ? refuse("That lead no longer exists.") : null;
  const l = await R.getLead(c.q, c.tenantId, id.data);
  if (!l) return opts.forWrite ? refuse("That lead no longer exists.") : null;
  if (!c.seesTeam && l.ownerId !== c.userId) return opts.forWrite ? refuse("That lead isn’t yours.") : null;
  return l;
}

export function createLead(actor: Actor, meta: Meta, input: { contactId: string; source?: string }): Promise<Result<{ leadId: string }>> {
  return run(actor, "sales.workspace", async (c) => {
    const id = Id("That person isn’t in your prospects.").parse(input.contactId);
    const p = await R.getContact(c.q, c.tenantId, id);
    if (!p) return refuse("That person isn’t in your prospects.");
    if (await R.leadForContact(c.q, c.tenantId, p.id)) refuse("This person is already a lead.");
    const source = ["search", "ads", "idea", "owner"].includes(input.source ?? "") ? input.source! : "search";
    const leadId = await R.createLead(c.q, c.tenantId, { contactId: p.id, companyId: p.companyId, ownerId: c.userId, source });
    await publish(c.q, { type: "lead.created", payload: { leadId, source } });
    await log(c, meta, { action: "lead.created", targetType: "lead", targetId: leadId, label: `Added ${p.name} as a lead` });
    return ok({ leadId }, `${p.name} is now one of your leads`);
  });
}

const Activity = z.object({
  leadId: z.string(),
  kind: z.enum(["call", "email", "meeting", "text", "note"], { message: "Pick what you did." }),
  outcome: z.enum(OUTCOMES, { message: "Pick an outcome from the list." }).optional().nullable(),
  notes: z.string().max(2000, "Keep notes under 2,000 characters.").default(""),
  nextStep: z.string().trim().max(200, "Keep the next step under 200 characters.").optional(),
  nextAt: z.string().datetime({ offset: true, message: "Pick a date and time." }).optional().nullable(),
});

const ORDER: Stage[] = ["new", "contacted", "meeting", "proposal"];
const forward = (from: Stage, to: Stage) => ORDER.indexOf(to) > ORDER.indexOf(from) && ORDER.includes(from);

/** Logs a call, email, meeting, text or note, with an optional outcome tag and next step. */
export function logActivity(actor: Actor, meta: Meta, input: z.input<typeof Activity>): Promise<Result<undefined>> {
  return run(actor, "sales.workspace", async (c) => {
    const a = Activity.parse(input);
    if (a.notes.length > 2000) refuse("Keep notes under 2,000 characters.", "notes");
    const l = (await ownLead(c, a.leadId, { forWrite: true }))!;
    const outcome = a.outcome ?? null;
    await R.addActivity(c.q, c.tenantId, { leadId: l.id, userId: c.userId, kind: a.kind, outcome, notes: a.notes.trim() });
    const next: Stage | undefined = a.kind === "meeting" && forward(l.stage, "meeting") ? "meeting" : a.kind !== "note" && l.stage === "new" ? "contacted" : undefined;
    await R.updateLead(c.q, c.tenantId, l.id, { stage: next, lastOutcome: outcome ?? undefined, nextStep: a.nextStep, nextAt: a.nextAt === undefined ? undefined : a.nextAt ? new Date(a.nextAt) : null });
    if (a.kind === "call") await publish(c.q, { type: "call.logged", payload: { leadId: l.id, outcome: outcome ?? "none" } });
    if (a.kind === "meeting" && a.nextAt) await publish(c.q, { type: "meeting.booked", payload: { leadId: l.id, meetingId: `${l.id}:${a.nextAt}`, at: a.nextAt } });
    if (outcome) await publish(c.q, { type: "outcome.tagged", payload: { leadId: l.id, tag: outcome } });
    return ok(undefined, outcome ? `${KIND_LABEL[a.kind]} logged · ${OUTCOME_LABEL[outcome]}` : `${KIND_LABEL[a.kind]} logged`);
  });
}

const Move = z.object({
  leadId: z.string(),
  stage: z.enum(STAGES, { message: "Pick a stage." }),
  value: z.number().min(0, "Enter the deal value.").max(1_000_000_000).optional(),
  lostReason: z.string().trim().max(200).optional(),
});

/** Moves a lead to a stage. Won and lost are audited and published; a loss needs a reason. */
export function moveStage(actor: Actor, meta: Meta, input: z.input<typeof Move>): Promise<Result<undefined>> {
  return run(actor, "sales.workspace", async (c) => {
    const m = Move.parse(input);
    const l = (await ownLead(c, m.leadId, { forWrite: true }))!;
    if (m.stage === "lost" && !m.lostReason) refuse("Say why it was lost.", "lostReason");
    if (m.stage === l.stage && m.value === undefined) return ok(undefined, `Already ${STAGE_LABEL[m.stage]}`);
    const valueCents = m.value !== undefined ? Math.round(m.value * 100) : undefined;
    await R.updateLead(c.q, c.tenantId, l.id, { stage: m.stage, valueCents, lostReason: m.stage === "lost" ? m.lostReason! : null });
    await R.addActivity(c.q, c.tenantId, { leadId: l.id, userId: c.userId, kind: "stage", outcome: null, notes: `${STAGE_LABEL[l.stage]} → ${STAGE_LABEL[m.stage]}${m.lostReason ? `: ${m.lostReason}` : ""}` });
    if (m.stage === "won") await publish(c.q, { type: "deal.won", payload: { dealId: l.id, value: (valueCents ?? l.valueCents) / 100 } });
    if (m.stage === "lost") await publish(c.q, { type: "deal.lost", payload: { dealId: l.id, reason: m.lostReason! } });
    await log(c, meta, { action: "lead.stage_changed", targetType: "lead", targetId: l.id, label: `Moved ${l.name} to ${STAGE_LABEL[m.stage]}`,
      field: "Stage", before: STAGE_LABEL[l.stage], after: STAGE_LABEL[m.stage] });
    return ok(undefined, `${l.name} moved to ${STAGE_LABEL[m.stage]}`);
  });
}

/** Owner only: hands one lead to someone else on the team (rep continuity). */
export function reassignLead(actor: Actor, meta: Meta, input: { leadId: string; to: string }): Promise<Result<undefined>> {
  return run(actor, "team.manage", async (c) => {
    const l = (await ownLead(c, input.leadId, { forWrite: true }))!;
    const to = Id("Pick someone on your team.").parse(input.to);
    const names = await userNames(c.q, [to, l.ownerId]);
    if (!names.has(to)) refuse("Pick someone on your team.");
    await R.updateLead(c.q, c.tenantId, l.id, { ownerId: to });
    await log(c, meta, { action: "lead.reassigned", targetType: "lead", targetId: l.id, label: `Gave ${l.name} to ${names.get(to)}`, field: "Owner", before: names.get(l.ownerId) ?? "—", after: names.get(to)! });
    return ok(undefined, `${l.name} now belongs to ${names.get(to)}`);
  });
}

// ---------- Reads ----------

/** People who can hold leads: active owners and salespeople. */
export function sellers(actor: Actor) {
  return read(actor, async (c) => (await listPeople(c.q, c.tenantId)).filter((u) => u.status === "active" && isSeller(u.role)).map((u) => ({ id: u.id, name: u.name })));
}

export function pipeline(actor: Actor) {
  return read(actor, async (c) => {
    const leads = await R.leads(c.q, c.tenantId, c.seesTeam ? null : c.userId);
    const owners = c.seesTeam ? await userNames(c.q, [...new Set(leads.map((l) => l.ownerId))]) : new Map<string, string>();
    return { leads: leads.map((l) => ({ ...l, ownerName: owners.get(l.ownerId) ?? null })), stages: STAGES.map((s) => ({ key: s, label: STAGE_LABEL[s] })) };
  });
}

export function leadDetail(actor: Actor, leadId: string) {
  return read(actor, async (c) => {
    const lead = await ownLead(c, leadId);
    if (!lead) return null;
    const activity = await R.activityFor(c.q, c.tenantId, lead.id);
    const names = await userNames(c.q, [lead.ownerId, ...activity.map((a) => a.userId)]);
    const found = await R.getCompany(c.q, c.tenantId, lead.companyId);
    const company = found && R.publicCompany(found);
    return { lead, company, ownerName: names.get(lead.ownerId) ?? "—", activity: activity.map((a) => ({ ...a, by: names.get(a.userId) ?? "—" })) };
  });
}

/** My dashboard: today's follow-ups, this month's results and outcome tags. The owner sees the whole team. */
export function dashboard(actor: Actor) {
  return read(actor, async (c) => {
    const who = c.seesTeam ? null : c.userId;
    const all = await R.leads(c.q, c.tenantId, who);
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const endOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const open = all.filter((l) => l.stage !== "won" && l.stage !== "lost");
    const wonThisMonth = all.filter((l) => l.stage === "won" && l.updatedAt >= monthStart);
    const counts = await R.activityCounts(c.q, c.tenantId, who, monthStart);
    const outcomes = Object.fromEntries(OUTCOMES.map((o) => [o, counts.filter((x) => x.outcome === o).reduce((a, x) => a + x.n, 0)])) as Record<Outcome, number>;
    const kinds = (k: string) => counts.filter((x) => x.kind === k).reduce((a, x) => a + x.n, 0);
    return {
      open: open.length,
      byStage: STAGES.map((s) => ({ key: s, label: STAGE_LABEL[s], count: all.filter((l) => l.stage === s).length })),
      won: { count: wonThisMonth.length, valueCents: wonThisMonth.reduce((a, l) => a + l.valueCents, 0) },
      calls: kinds("call"), meetings: kinds("meeting"), emails: kinds("email"),
      outcomes,
      dueToday: open.filter((l) => l.nextAt && l.nextAt < endOfDay).sort((a, b) => +a.nextAt! - +b.nextAt!).slice(0, 8),
      untouched: open.filter((l) => l.stage === "new").slice(0, 5),
      recent: await R.recentActivity(c.q, c.tenantId, who, 8),
    };
  });
}

/** Owner's Sales page: each seller's accounts, open deals and wins, what buyers say, and every deal. */
export function teamSales(actor: Actor) {
  return run(actor, "business.settings", async (c) => {
    const all = await R.leads(c.q, c.tenantId, null, 2000);
    const people = (await listPeople(c.q, c.tenantId)).filter((u) => u.status === "active" && isSeller(u.role));
    const names = new Map(people.map((u) => [u.id, u.name]));
    for (const id of await userNames(c.q, all.map((l) => l.ownerId)).then((m) => [...m])) names.set(id[0], id[1]);
    const ids = [...new Set([...people.map((p) => p.id), ...all.map((l) => l.ownerId)])];
    const open = (l: LeadRow) => l.stage !== "won" && l.stage !== "lost";
    const counts = await R.activityCounts(c.q, c.tenantId, null, new Date(Date.now() - 90 * 86400000));
    return ok({
      team: ids.map((id) => {
        const mine = all.filter((l) => l.ownerId === id);
        return { id, name: names.get(id) ?? "—", accounts: new Set(mine.map((l) => l.companyId)).size, open: mine.filter(open).length,
          openValueCents: mine.filter(open).reduce((a, l) => a + l.valueCents, 0), won: mine.filter((l) => l.stage === "won").length };
      }).filter((r) => r.accounts > 0 || people.some((p) => p.id === r.id && p.id !== c.userId)),
      tags: OUTCOMES.map((o) => ({ key: o, label: OUTCOME_LABEL[o], count: counts.filter((x) => x.outcome === o).reduce((a, x) => a + x.n, 0) })),
      deals: all.map((l) => ({ id: l.id, name: l.name, company: l.company, owner: names.get(l.ownerId) ?? "—", ownerId: l.ownerId, stage: l.stage, stageLabel: STAGE_LABEL[l.stage],
        next: l.nextAt, valueCents: l.valueCents })),
    });
  });
}
