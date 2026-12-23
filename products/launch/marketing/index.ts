/**
 * The Marketing department: approvals for anything leaving marketing, the monthly research budget, notifications and
 * summarised sales insight. Screens call the actor functions; other modules call the in-transaction ones
 * (submitForApproval, isApproved, checkRunBudget, recordResearchSpend, onApproved, registerApprovalSource).
 */
import "server-only";
import { z } from "zod";
import { assertCan, can, isMarketing, type Actor, type Permission } from "@/platform/identity";
import * as Dir from "@/platform/identity";
import { outcomeSummary, OUTCOME_LABEL, OUTCOMES } from "@/products/launch/sales";
import { withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { registerConsumer } from "@/shared/events/consume";
import type { ApprovalKind, DeliveredEvent } from "@/shared/events/contracts";
import { num } from "@/shared/format";
import * as R from "./repo";

export { KINDS, type ApprovalRow, type SourceRef, type Status } from "./repo";
/** What can be submitted for approval, re-exported from the event contracts. */
export type { ApprovalKind } from "@/shared/events/contracts";
/** The caller's IP and user agent, for the audit log. */
export type Meta = { ip: string; userAgent: string };
/** What every marketing action returns. */
export type Result<T = undefined> = { ok: true; message: string; data: T } | { ok: false; error: string; field?: string };
const ok = <T>(data: T, message = "Done"): Result<T> => ({ ok: true, message, data });

/** A refusal the screen shows to the person (with the field it belongs to). */
export class UserError extends Error { constructor(msg: string, public field?: string) { super(msg); } }
const refuse = (msg: string, field?: string): never => { throw new UserError(msg, field); };

export { waiting, OVERDUE_HOURS, ESCALATE_HOURS, type Waiting } from "./waiting";
/** How each approval kind is shown. */
export const KIND_LABEL: Record<ApprovalKind, string> = {
  ad_copy: "Ad copy", buyer_profile: "Buyer profile for sales", campaign_draft: "Campaign draft", extra_paid_round: "Extra paid round", over_budget_run: "Run over budget",
};
/** Kinds a lead may edit before approving. A paid round or an over-budget run is approved or rejected as asked. */
const EDITABLE = new Set<ApprovalKind>(["ad_copy", "buyer_profile", "campaign_draft"]);
const MAX_PAYLOAD = 30_000;
/** Below this many outcomes, the breakdown is hidden so a single deal can't be picked out. */
export const MIN_OUTCOMES = 5;

type Ctx = { q: Queryable; tenantId: string; userId: string; role: Actor["role"] };
async function run<T>(actor: Actor, perm: Permission, fn: (c: Ctx) => Promise<Result<T>>): Promise<Result<T>> {
  assertCan(actor, perm, { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!;
  try {
    return await withTenant({ tenantId, userId: actor.userId, role: actor.role as Exclude<Actor["role"], "super_admin"> }, (q) => fn({ q, tenantId, userId: actor.userId, role: actor.role }));
  } catch (e) {
    if (e instanceof UserError) return e.field ? { ok: false, error: e.message, field: e.field } : { ok: false, error: e.message };
    if (e instanceof z.ZodError) {
      const i = e.issues[0];
      const field = typeof i?.path[0] === "string" ? i.path[0] : undefined;
      return field ? { ok: false, error: i?.message ?? "Check the details and try again.", field } : { ok: false, error: i?.message ?? "Check the details and try again." };
    }
    throw e;
  }
}

const log = (q: Queryable, meta: Meta | null, e: { action: string; targetId: string; label: string; field?: string; before?: string; after?: string; reason?: string | null }) =>
  audit(q, { action: e.action, targetType: "approval", targetId: e.targetId, reason: e.reason ?? null, ip: meta?.ip ?? null, userAgent: meta?.userAgent ?? null,
    metadata: { field: e.field ?? "Status", before: e.before ?? "—", after: e.after ?? "—", label: e.label } });

const Payload = z.record(z.string(), z.unknown()).refine((p) => JSON.stringify(p).length <= MAX_PAYLOAD, "That's too long to send. Shorten it and try again.");
const Id = z.string().uuid("That item no longer exists.");

// ---------- Other modules: decision hooks and draft sources ----------
type Hook = (q: Queryable, a: R.ApprovalRow & { decidedPayload: Record<string, unknown> }, decider: Actor) => Promise<void>;
const hooks = new Map<ApprovalKind, Hook>();
/**
 * Run work in another module when a kind is approved, inside the decision's transaction (so if it fails, the decision
 * rolls back). Research registers buyer_profile here to send the profile to sales.
 */
export function onApproved(kind: ApprovalKind, hook: Hook): void { hooks.set(kind, hook); }

type Source = { load: (q: Queryable, id: string) => Promise<Record<string, unknown> | null> };
const sources = new Map<string, Source>();
/** A module that keeps its own drafts (ads) tells marketing how to read one for review. */
export function registerApprovalSource(module: string, source: Source): void { sources.set(module, source); }

// ---------- Submitting ----------
/** Something a marketing member sends for approval. */
export type SubmitInput = { kind: ApprovalKind; title: string; payload: Record<string, unknown>; experimentId?: string | null; credits?: number | null; sourceRef?: R.SourceRef | null };
const Submit = z.object({
  kind: z.enum(R.KINDS, { message: "Pick what you're sending." }),
  title: z.string().trim().min(1, "Give it a short title.").max(200, "Keep the title under 200 characters."),
  payload: Payload,
  experimentId: z.string().uuid().nullish(),
  credits: z.number().int().min(0).max(1_000_000).nullish(),
  sourceRef: z.object({ module: z.string().regex(/^[a-z]{2,30}$/), id: z.string().min(1).max(100) }).nullish(),
});

/** Files work for a lead's decision, inside the caller's transaction. The submitter is the signed-in person (or, for system work, `submittedBy`). */
export async function submitForApproval(q: Queryable, actor: Actor, input: SubmitInput, submittedBy = actor.userId, meta: Meta | null = null): Promise<string | null> {
  const p = Submit.parse(input);
  const tenantId = actor.tenantId!;
  const id = await R.insertApproval(q, { tenantId, kind: p.kind, title: p.title, payload: p.payload, experimentId: p.experimentId ?? null, credits: p.credits ?? null,
    sourceRef: p.sourceRef ?? null, submittedBy });
  if (!id) return null; // already filed for this draft
  await R.addHistory(q, { tenantId, approvalId: id, actorUserId: submittedBy, action: "submitted" });
  await log(q, meta, { action: "marketing.submitted", targetId: id, after: "Waiting for approval", label: `${KIND_LABEL[p.kind]} sent for approval: ${p.title}` });
  await publish(q, { type: "marketing.approval_submitted", payload: { approvalId: id, kind: p.kind, experimentId: p.experimentId ?? null } });
  const deciders = (await Dir.listPeople(q, tenantId)).filter((u) => u.status === "active" && u.jobs.some((r) => r === "marketing_lead" || r === "owner") && u.id !== submittedBy).map((u) => u.id);
  await R.notify(q, tenantId, deciders, "approval_waiting", id);
  return id;
}

/** Sends something for approval (marketing.submit). Leads are notified. */
export function submit(actor: Actor, meta: Meta, input: SubmitInput) {
  return run(actor, "marketing.submit", async ({ q }) => {
    const id = await submitForApproval(q, actor, input, actor.userId, meta);
    if (!id) refuse("This has already been sent for approval.");
    return ok({ id: id! }, "Sent for approval");
  });
}

// ---------- Deciding ----------
/** A lead's decision on an approval, with an optional note or edited payload. */
export type DecideInput = { approvalId: string; decision: "approve" | "reject" | "edit_approve"; note?: string | null; editedPayload?: Record<string, unknown> | null };
const Decide = z.object({
  approvalId: Id,
  decision: z.enum(["approve", "reject", "edit_approve"]),
  note: z.string().trim().max(2000, "Keep the note under 2,000 characters.").nullish(),
  editedPayload: Payload.nullish(),
});

/** Approve, reject with a note, or edit and approve. Leads and the owner only; never your own submission. */
export function decide(actor: Actor, meta: Meta, input: DecideInput) {
  return run(actor, "marketing.approve", async ({ q, tenantId, userId }) => {
    const p = Decide.parse(input);
    const a = await R.getApproval(q, p.approvalId, true);
    if (!a) refuse("That item no longer exists.");
    if (a!.submittedBy === userId) refuse("You can’t decide your own work. Another marketing lead or the owner needs to.");
    if (a!.status !== "pending") refuse(a!.status === "withdrawn" ? "This was withdrawn by the person who sent it." : "This has already been decided.");
    const note = p.note ? p.note : null;
    if (p.decision === "reject" && !note) refuse("Say why, so they can fix it.", "note");
    let edited: Record<string, unknown> | null = null;
    if (p.decision === "edit_approve") {
      if (!EDITABLE.has(a!.kind)) refuse(`${KIND_LABEL[a!.kind]} can only be approved or rejected.`);
      if (!p.editedPayload) refuse("Make your edit, then approve.");
      edited = p.editedPayload!;
    }
    const status = p.decision === "reject" ? "rejected" : "approved";
    const action: R.HistoryAction = p.decision === "reject" ? "rejected" : p.decision === "edit_approve" ? "edited_approved" : "approved";
    await R.setDecision(q, a!.id, { status, decidedBy: userId, note, editedPayload: edited });
    await R.addHistory(q, { tenantId, approvalId: a!.id, actorUserId: userId, action, note });
    const verb = action === "rejected" ? "Rejected" : action === "edited_approved" ? "Edited and approved" : "Approved";
    await log(q, meta, { action: `marketing.${action}`, targetId: a!.id, before: "Waiting for approval", after: verb, reason: note, label: `${verb}: ${a!.title}` });
    await publish(q, { type: "marketing.approval_decided", payload: { approvalId: a!.id, kind: a!.kind, sourceRef: a!.sourceRef, decision: action,
      experimentId: a!.experimentId, note, editedPayload: edited } });
    await R.notify(q, tenantId, [a!.submittedBy], action, a!.id);
    if (status === "approved") {
      const hook = hooks.get(a!.kind);
      if (hook) await hook(q, { ...a!, status: "approved", decidedBy: userId, note, editedPayload: edited, decidedPayload: edited ?? a!.payload }, actor);
    }
    return ok({ id: a!.id, status }, verb);
  });
}

/** The person who sent it can take it back while it waits. */
export function withdraw(actor: Actor, meta: Meta, input: { approvalId: string }) {
  return run(actor, "marketing.submit", async ({ q, tenantId, userId }) => {
    const a = await R.getApproval(q, Id.parse(input.approvalId), true);
    if (!a || a.submittedBy !== userId) refuse("Only the person who sent it can withdraw it.");
    if (a!.status !== "pending") refuse("This has already been decided.");
    await R.setWithdrawn(q, a!.id);
    await R.addHistory(q, { tenantId, approvalId: a!.id, actorUserId: userId, action: "withdrawn" });
    await log(q, meta, { action: "marketing.withdrawn", targetId: a!.id, before: "Waiting for approval", after: "Withdrawn", label: `Withdrawn: ${a!.title}` });
    return ok({ id: a!.id }, "Withdrawn");
  });
}

/** True only for an approved item of this business (RLS keeps other businesses out). */
export async function isApproved(q: Queryable, approvalId: string): Promise<boolean> {
  if (!Id.safeParse(approvalId).success) return false;
  return (await R.getApproval(q, approvalId))?.status === "approved";
}

/**
 * The newest request another module filed for one piece of work, or null: its reference, or that reference followed by
 * ":…" for a repeat after a "no". The module asks here instead of remembering an id, which it can lose or let go stale.
 */
export async function latestApprovalFor(q: Queryable, ref: { module: string; id: string }): Promise<{ id: string; status: R.ApprovalRow["status"] } | null> {
  return R.latestBySource(q, ref);
}

// ---------- Reading ----------
type Named<T> = T & { submittedByName: string; decidedByName: string | null };
async function withNames<T extends { submittedBy: string; decidedBy: string | null }>(q: Queryable, rows: T[]): Promise<Named<T>[]> {
  const names = await Dir.userNames(q, rows.flatMap((r) => [r.submittedBy, r.decidedBy]));
  return rows.map((r) => ({ ...r, submittedByName: names.get(r.submittedBy) ?? "Former team member", decidedByName: r.decidedBy ? names.get(r.decidedBy) ?? "Former team member" : null }));
}

/** Waiting for this lead or owner: everything pending except their own work. */
export function inbox(actor: Actor) {
  return run(actor, "marketing.approve", async ({ q, userId }) => ok(await withNames(q, await R.listApprovals(q, { status: "pending", notSubmittedBy: userId }))));
}
/** Decided items for the department's record (leads and the owner). */
export function decided(actor: Actor) {
  return run(actor, "marketing.approve", async ({ q }) => ok(await withNames(q, (await R.listApprovals(q, { limit: 200 })).filter((a) => a.status !== "pending"))));
}
/** What this person sent and where it stands. */
export function mySubmissions(actor: Actor) {
  return run(actor, "marketing.submit", async ({ q, userId }) => ok(await withNames(q, await R.listApprovals(q, { submittedBy: userId }))));
}
/** How many approvals are waiting for this person (0 for people who can't approve). */
export function inboxCount(actor: Actor) {
  return run(actor, "marketing.workspace", async ({ q, userId }) => ok(can(actor, "marketing.approve", { tenantId: actor.tenantId }) ? await R.countPendingFor(q, userId) : 0));
}

/** One item with its history. Members see their own; leads and the owner see the department's. */
export function approvalDetail(actor: Actor, id: string) {
  return run(actor, "marketing.workspace", async ({ q, userId }) => {
    const a = Id.safeParse(id).success ? await R.getApproval(q, id) : null;
    if (!a) refuse("That item no longer exists.");
    if (!can(actor, "marketing.approve", { tenantId: actor.tenantId }) && a!.submittedBy !== userId) refuse("That item no longer exists.");
    let payload = a!.payload;
    if (a!.sourceRef && sources.has(a!.sourceRef.module)) payload = (await sources.get(a!.sourceRef.module)!.load(q, a!.sourceRef.id)) ?? payload;
    const [named] = await withNames(q, [{ ...a!, payload }]);
    const h = await R.history(q, a!.id);
    const names = await Dir.userNames(q, h.map((x) => x.by));
    return ok({ ...named, canDecide: can(actor, "marketing.approve", { tenantId: actor.tenantId }) && a!.submittedBy !== userId && a!.status === "pending",
      canEdit: EDITABLE.has(a!.kind), history: h.map((x) => ({ ...x, byName: x.by ? names.get(x.by) ?? "Former team member" : "Prove and Launch" })) });
  });
}

// ---------- Notifications ----------
/** This person's marketing notifications. */
export function notifications(actor: Actor) {
  return run(actor, "marketing.workspace", async ({ q, userId }) => ok(await R.notificationsFor(q, userId)));
}
/** Marks this person's notifications as read. */
export function markNotificationsRead(actor: Actor) {
  return run(actor, "marketing.workspace", async ({ q, userId }) => { await R.markRead(q, userId); return ok(undefined); });
}

// ---------- Budget ----------
const monthStart = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
async function budgetIn(q: Queryable, tenantId: string) {
  const limit = await R.getBudget(q, tenantId);
  const spent = await R.spentSince(q, tenantId, monthStart());
  return { limit, spent, left: limit === null ? null : Math.max(0, limit - spent), resetsOn: new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1)) };
}
/** This month's marketing budget and spend (marketing.budget.read). */
export function budget(actor: Actor) {
  return run(actor, "marketing.budget.read", async ({ q, tenantId }) => ok(await budgetIn(q, tenantId)));
}
/** The owner sets the monthly research credits. null removes the cap. */
export function setBudget(actor: Actor, meta: Meta, input: { monthlyCredits: number | null }) {
  return run(actor, "marketing.budget.set", async ({ q, tenantId, userId }) => {
    const credits = z.number({ message: "Enter a whole number of credits." }).int("Enter a whole number of credits.").min(0, "Use 0 or more.").max(10_000_000, "That's more than any plan allows.").nullable().parse(input.monthlyCredits);
    const before = await R.getBudget(q, tenantId);
    await R.setBudgetRow(q, tenantId, credits, userId);
    const show = (n: number | null) => (n === null ? "No limit" : `${num(n)} credits a month`);
    await audit(q, { action: "marketing.budget_set", targetType: "budget", targetId: tenantId, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { field: "Research budget", before: show(before), after: show(credits), label: `Marketing research budget set to ${show(credits)}` } });
    await publish(q, { type: "marketing.budget_set", payload: { monthlyCredits: credits } });
    return ok({ monthlyCredits: credits }, "Budget saved");
  });
}

/** Whether a run fits the budget, or needs an over-budget approval. */
export type BudgetCheck = { ok: true } | { ok: false; needsApproval: true; left: number };
/**
 * Called by research before a run starts. Within this month's budget: go ahead. Over it: file an over_budget_run
 * approval and wait, unless `approvalId` names an approved one for at least these credits. The owner sets the budget
 * and is never stopped by it; the business wallet still limits everyone.
 */
export async function checkRunBudget(q: Queryable, actor: Actor, credits: number, opts: { approvalId?: string } = {}): Promise<BudgetCheck> {
  assertCan(actor, "research.workspace", { tenantId: actor.tenantId });
  if (actor.role === "owner") return { ok: true };
  const b = await budgetIn(q, actor.tenantId!);
  if (b.left === null || credits <= b.left) return { ok: true };
  if (opts.approvalId && Id.safeParse(opts.approvalId).success) {
    const a = await R.getApproval(q, opts.approvalId);
    if (a && a.status === "approved" && a.kind === "over_budget_run" && (a.credits ?? 0) >= credits) return { ok: true };
  }
  return { ok: false, needsApproval: true, left: b.left };
}
/** Research records what a run charged against the department budget (negative to refund a failed run). */
export async function recordResearchSpend(q: Queryable, actor: Actor, s: { experimentId: string | null; credits: number; approvalId?: string | null }): Promise<void> {
  assertCan(actor, "research.workspace", { tenantId: actor.tenantId });
  await R.addSpend(q, { tenantId: actor.tenantId!, experimentId: s.experimentId, credits: Math.trunc(s.credits), approvalId: s.approvalId ?? null, actorUserId: actor.userId });
}

// ---------- Summarised sales insight ----------
/** "60% said too expensive": outcome tags only, for the last `days` days. Hidden below MIN_OUTCOMES. */
export function salesInsight(actor: Actor, input: { days?: number } = {}) {
  return run(actor, "marketing.insight", async ({ q }) => {
    const days = [7, 30, 90].includes(input.days ?? 30) ? input.days ?? 30 : 30;
    const to = new Date();
    const counts = await outcomeSummary(q, new Date(to.getTime() - days * 864e5), new Date(to.getTime() + 60_000));
    const total = OUTCOMES.reduce((n, o) => n + counts[o], 0);
    if (total < MIN_OUTCOMES) return ok({ total, enough: false, outcomes: [] as { outcome: string; label: string; n: number; pct: number }[], minimum: MIN_OUTCOMES, days });
    return ok({ total, enough: true, minimum: MIN_OUTCOMES, days,
      outcomes: OUTCOMES.map((o) => ({ outcome: o as string, label: OUTCOME_LABEL[o], n: counts[o], pct: Math.round((counts[o] / total) * 100) })) });
  });
}

// ---------- Events: ad copy drafted in the ads module ----------
/** Consumer name for turning ad drafts into approvals. */
export const AD_DRAFT_CONSUMER = "marketing.ad-drafts";
async function onAdDraft(q: Queryable, e: DeliveredEvent) {
  const p = (e as DeliveredEvent<"ad.draft_created">).payload;
  if (!e.tenantId || !Id.safeParse(p.submittedBy).success) return;
  const who = await Dir.getUser(q, p.submittedBy);
  const drafts = who?.jobs.find((r) => isMarketing(r) || r === "owner");   // marketing may be one of several jobs
  // Only someone in this business's Marketing department, or its owner, can have drafted it. An owner's draft still goes to
  // a marketing lead: nobody decides their own submission.
  if (!who || who.tenantId !== e.tenantId || !drafts || who.status !== "active") return;
  const drafter: Actor = { userId: who.id, tenantId: e.tenantId, role: drafts };
  const copy = sources.get("ads") ? await sources.get("ads")!.load(q, p.draftId) : null;
  await submitForApproval(q, drafter, { kind: "ad_copy", title: `Ad copy · ${String(p.optionLabel ?? "").slice(0, 150) || "Draft"}`, payload: copy ?? {},
    experimentId: p.experimentId ?? null, sourceRef: { module: "ads", id: String(p.draftId).slice(0, 100) } }, who.id);
}
/** Registers the marketing module's event consumers. */
export function registerMarketingConsumers(): void {
  registerConsumer({ name: AD_DRAFT_CONSUMER, types: ["ad.draft_created"], handle: onAdDraft });
}
registerMarketingConsumers();
