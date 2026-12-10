import "server-only";
import { z } from "zod";
import { assertCan, type Actor } from "@/modules/identity/permissions";
import { getRunIntake } from "@/modules/identity/directory";
import { resultsFor } from "@/modules/identity/run-intake";
import { hashSubject } from "@/modules/privacy";
import { assistantServiceToken } from "@/modules/integrations";
import { currentMasker, maskForOutsideModel } from "./masking";
import { withPlatform, withSystem, withTenant, type TenantContext } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { publish } from "@/shared/events/outbox";
import { audit } from "@/shared/security/audit";
import { afterApproval, allowedLevel, ceilingFor, ruleText, startingLevel, type Mode } from "./autonomy";
import { checkInputs, getAction, getSkill, skillsForResult } from "./skills";
import { getTool } from "./tools";
import { DEFAULT_LIMITS, isLevel, Limits, type Level } from "./types";
import { now, runIsOn, stepDown } from "./orchestrator";
import type { PolicyCheck } from "./policy";
import * as R from "./repo";

/**
 * Run (agents), Stage 2: the commands owners and the platform use, and the entry points for scheduled work.
 *
 * Every command checks the permission on the server (assertCan, which also refuses when Run is off), runs in one
 * transaction as the person (withTenant / withPlatform) so row-level security applies, and writes the audit log in that
 * same transaction. Commands return `{ ok, message, data }` or `{ ok: false, error }` with a message a person can act on;
 * a missing permission throws ForbiddenError (a 403). The department head lives in ./orchestrator.ts.
 */

export { submitTask, startPlanning, startDuePlanning, runAgentJobs, setClockForTests, setJobTenantsForTests, type TaskRequest } from "./orchestrator";
export { registerTool, clearToolsForTests, type Tool, type ToolContext, type ToolResult } from "./tools";
export { setPlannerForTests, type Planner, type PlanInput, type TaskSpec } from "./planner";
export { purgeExpiredMemory } from "./memory";
export { LEVEL_NAMES, type Level } from "./types";

/** What a command returns. */
export type Result<T = Record<string, unknown>> = { ok: true; message: string; data?: T } | { ok: false; error: string; field?: string };
/** Request details for the audit log. */
export type Meta = { ip?: string | null; userAgent?: string | null };

/** Screens always show this next to an agent's first name. */
export const AGENT_LABEL = "AI agent";
/** How long after acting a reversible action can be undone. */
export const UNDO_WINDOW_MS = 30 * 60_000;

const ok = <T>(message: string, data?: T): Result<T> => ({ ok: true, message, data });
const fail = (error: string, field?: string): Result<never> => ({ ok: false, error, ...(field ? { field } : {}) });
const NOT_FOUND = "That isn't one of your agents' items";

function ctxOf(actor: Actor): TenantContext {
  return { tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as TenantContext["role"] };
}
/** Checks the permission and runs fn in the person's own business. */
async function asOwner<T>(actor: Actor, perm: "run.workspace" | "run.manage" | "run.approve", fn: (q: Queryable, tenantId: string) => Promise<T>): Promise<T> {
  assertCan(actor, perm, { tenantId: actor.tenantId });
  return withTenant(ctxOf(actor), (q) => fn(q, actor.tenantId!));
}
const auditOf = (meta: Meta) => ({ ip: meta.ip ?? null, userAgent: meta.userAgent ?? null });

// ─── Hiring ───────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Hires an agent for the result the business chose (its Run intake, or the industry and result given). The agent gets
 * its industry's first name, the newest version of each skill the result needs, the strictest limits, and every action
 * at a safe starting level (reading and reporting at 3, sends and most actions at Draft, money and the like at Recommend).
 */
export async function hireAgent(actor: Actor, meta: Meta, input: { industry?: string; result?: string }): Promise<Result<{ agentId: string }>> {
  return asOwner(actor, "run.manage", async (q, tenantId) => {
    const intake = input.industry && input.result ? { industry: input.industry, result: input.result } : await getRunIntake(q, tenantId);
    if (!intake) return fail("Choose your industry and the result you want first", "industry");
    if (!resultsFor(intake.industry).includes(intake.result)) return fail("Choose a result from the list for your industry", "result");
    const name = (await R.nameFor(q, intake.industry)) ?? (await R.nameFor(q, "General business")) ?? "Sam";
    const skills = skillsForResult(intake.result).map((k) => getSkill(k)!).filter(Boolean);
    const agentId = await R.insertAgent(q, { tenantId, name, industry: intake.industry, result: intake.result, skills: skills.map((s) => ({ key: s.key, version: s.version })), limits: DEFAULT_LIMITS, by: actor.userId });
    await R.settings(q, tenantId);
    await R.insertAutonomy(q, tenantId, agentId, skills.flatMap((s) => s.actions.map((a) => ({ action: `${s.key}.${a.key}`, actionClass: a.class, sends: a.sends, ceiling: ceilingFor(a.class), level: startingLevel(a) }))), actor.userId);
    await audit(q, { action: "agent.hired", targetType: "agent", targetId: agentId, ...auditOf(meta), metadata: { industry: intake.industry, result: intake.result, skills: skills.map((s) => `${s.key}@${s.version}`) } });
    await publish(q, { type: "agent.hired", payload: { agentId, industry: intake.industry, skills: skills.map((s) => s.key) } });
    return ok(`${name} (${AGENT_LABEL}) is hired`, { agentId });
  });
}

/** The business's agents for screens: first name, the "AI agent" label, industry, result, status and skills. */
export async function listAgents(actor: Actor): Promise<Result<{ id: string; name: string; label: string; industry: string; result: string; status: string; skills: string[] }[]>> {
  return asOwner(actor, "run.workspace", async (q, tenantId) => ok("Agents", (await R.agents(q, tenantId)).map((a) => ({
    id: a.id, name: a.name, label: AGENT_LABEL, industry: a.industry, result: a.result, status: a.status, skills: a.skills.map((s) => getSkill(s.key, s.version)?.name ?? s.key) }))));
}

// ─── Autonomy and limits ──────────────────────────────────────────────────────────────────────────────────────────

/** Sets how far one action may go alone. Refused above its ceiling, or for a send above Draft while unattended sending is off. */
export async function setAutonomy(actor: Actor, meta: Meta, input: { agentId: string; action: string; level: number }): Promise<Result> {
  return asOwner(actor, "run.manage", async (q, tenantId) => {
    if (!isLevel(input.level)) return fail("Choose a level from 0 to 4", "level");
    const row = R.isUuid(input.agentId) ? await R.autonomy(q, tenantId, input.agentId, String(input.action), true) : null;
    if (!row) return fail(NOT_FOUND);
    const s = await R.settings(q, tenantId);
    const allowed = allowedLevel({ class: row.actionClass as never, sends: row.sends }, input.level, s.unattendedSends);
    if (!allowed.ok) return fail(allowed.reason, "level");
    await R.saveAutonomy(q, tenantId, input.agentId, row.action, { level: input.level, cleanApprovals: row.cleanApprovals, suggestedLevel: row.suggestedLevel !== null && row.suggestedLevel > input.level ? row.suggestedLevel : null }, actor.userId);
    await audit(q, { action: "agent.autonomy_changed", targetType: "agent", targetId: input.agentId, ...auditOf(meta), metadata: { action: row.action, from: row.level, to: input.level } });
    await publish(q, { type: "agent.autonomy_changed", payload: { agentId: input.agentId, action: row.action, from: row.level, to: input.level, cause: "owner" } });
    return ok("Saved");
  });
}

/** Saves an agent's limits (hours, money, discounts, channels, countries). */
export async function setLimits(actor: Actor, meta: Meta, input: { agentId: string; limits: unknown }): Promise<Result> {
  return asOwner(actor, "run.manage", async (q, tenantId) => {
    const parsed = Limits.safeParse(input.limits);
    if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Those limits aren't valid", "limits");
    if (!R.isUuid(input.agentId) || !(await R.setLimits(q, tenantId, input.agentId, parsed.data))) return fail(NOT_FOUND);
    await audit(q, { action: "agent.limits_changed", targetType: "agent", targetId: input.agentId, ...auditOf(meta), metadata: { limits: parsed.data } });
    return ok("Limits saved");
  });
}

/**
 * Turns unattended sending on or off for the whole business. Off is the default (decision 2026-12-06: a person approves
 * every send). Turning it off pulls every send back to Draft at once.
 */
export async function setUnattendedSends(actor: Actor, meta: Meta, input: { on: boolean }): Promise<Result> {
  return asOwner(actor, "run.manage", async (q, tenantId) => {
    const on = input.on === true;
    const before = await R.settings(q, tenantId);
    if (before.unattendedSends === on) return ok(on ? "Unattended sending is already on" : "Unattended sending is already off");
    let changed: { agentId: string; action: string; from: number }[] = [];
    if (!on) {
      changed = await R.sendsBackToDraft(q, tenantId, actor.userId);
      await R.clearSendSuggestions(q, tenantId);
    }
    await R.setUnattended(q, tenantId, on, actor.userId);
    await audit(q, { action: "agent.unattended_sends_changed", ...auditOf(meta), metadata: { on, sendsBackToDraft: changed.length } });
    await publish(q, { type: "agent.unattended_sends_changed", payload: { on } });
    for (const c of changed) await publish(q, { type: "agent.autonomy_changed", payload: { agentId: c.agentId, action: c.action, from: c.from, to: 2, cause: "unattended_sends_off" } });
    return ok(on ? "Agents may now send on their own where you allow it" : "A person now approves every message again");
  });
}

/** Accepts an earned-autonomy suggestion: the action moves up the one level suggested. */
export async function acceptSuggestion(actor: Actor, meta: Meta, input: { agentId: string; action: string }): Promise<Result> {
  return asOwner(actor, "run.manage", async (q, tenantId) => {
    const row = R.isUuid(input.agentId) ? await R.autonomy(q, tenantId, input.agentId, String(input.action), true) : null;
    if (!row) return fail(NOT_FOUND);
    if (row.suggestedLevel === null) return fail("There's no suggestion waiting for that action");
    const s = await R.settings(q, tenantId);
    const allowed = allowedLevel({ class: row.actionClass as never, sends: row.sends }, row.suggestedLevel, s.unattendedSends);
    if (!allowed.ok) return fail(allowed.reason);
    await R.saveAutonomy(q, tenantId, input.agentId, row.action, { level: row.suggestedLevel, cleanApprovals: 0, suggestedLevel: null }, actor.userId);
    await R.appendEvidence(q, { tenantId, agentId: input.agentId, kind: "autonomy", action: row.action, level: row.suggestedLevel, approverId: actor.userId, recommendation: { from: row.level, to: row.suggestedLevel, cause: "suggestion" } });
    await audit(q, { action: "agent.suggestion_accepted", targetType: "agent", targetId: input.agentId, ...auditOf(meta), metadata: { action: row.action, from: row.level, to: row.suggestedLevel } });
    await publish(q, { type: "agent.autonomy_changed", payload: { agentId: input.agentId, action: row.action, from: row.level, to: row.suggestedLevel, cause: "suggestion" } });
    return ok("Level raised");
  });
}

/** Records a complaint or an error about an action: it steps down one level at once. */
export async function reportIncident(actor: Actor, meta: Meta, input: { agentId: string; action: string; kind: "complaint" | "error"; note: string }): Promise<Result> {
  return asOwner(actor, "run.manage", async (q, tenantId) => {
    if (input.kind !== "complaint" && input.kind !== "error") return fail("Say whether it was a complaint or an error", "kind");
    const note = String(input.note ?? "").trim().slice(0, 300);
    if (!note) return fail("Say what happened", "note");
    if (!R.isUuid(input.agentId)) return fail(NOT_FOUND);
    const r = await stepDown(q, tenantId, input.agentId, String(input.action), input.kind, note, actor.userId);
    if (!r) return fail(NOT_FOUND);
    void meta;
    return ok(r.from === r.to ? "Recorded. That action already needs a person" : "Recorded, and that action now needs more approval");
  });
}

// ─── Pause ────────────────────────────────────────────────────────────────────────────────────────────────────────

async function setPaused(actor: Actor, meta: Meta, agentId: string | undefined, paused: boolean): Promise<Result> {
  return asOwner(actor, "run.manage", async (q, tenantId) => {
    if (agentId) {
      if (!R.isUuid(agentId) || !(await R.setAgentStatus(q, tenantId, agentId, paused ? "paused" : "active"))) return fail(NOT_FOUND);
      await R.appendEvidence(q, { tenantId, agentId, kind: paused ? "paused" : "resumed", approverId: actor.userId });
    } else {
      await R.settings(q, tenantId);
      await R.setCompanyPaused(q, tenantId, paused, actor.userId);
    }
    await audit(q, { action: paused ? "agent.paused" : "agent.resumed", targetType: agentId ? "agent" : "business", targetId: agentId ?? tenantId, ...auditOf(meta) });
    await publish(q, { type: paused ? "agent.paused" : "agent.resumed", payload: { agentId: agentId ?? null } });
    return ok(paused ? "Paused. Nothing is lost; work waits until you resume" : "Resumed");
  });
}
/** Pauses one agent, or every agent in the business when no agent is given. Work waits; nothing is lost. */
export const pause = (actor: Actor, meta: Meta, input: { agentId?: string }) => setPaused(actor, meta, input.agentId, true);
/** Resumes one agent, or the whole business. */
export const resume = (actor: Actor, meta: Meta, input: { agentId?: string }) => setPaused(actor, meta, input.agentId, false);

// ─── Approvals and the specialist queue ───────────────────────────────────────────────────────────────────────────

/** A hand-off as screens list it. */
export type HandoffView = { id: string; agentId: string; agentName: string; label: string; taskId: string | null; queue: "approvals" | "specialist"; reason: string; summary: string; createdAt: Date };

/** What is waiting for a person, newest first. */
export async function listHandoffs(actor: Actor): Promise<Result<HandoffView[]>> {
  return asOwner(actor, "run.workspace", async (q, tenantId) => ok("Waiting", (await R.pendingHandoffs(q, tenantId)).map((h) => ({
    id: h.id, agentId: h.agentId, agentName: h.agentName, label: AGENT_LABEL, taskId: h.taskId, queue: h.queue, reason: h.reason, summary: h.summary, createdAt: h.createdAt }))));
}

const PERSON_ACTS = new Set(["recommend", "high_risk", "outside_limits"]);
const APPROVES_ACTION = new Set(["draft", "low_confidence"]);
const COUNTS_FOR_AUTONOMY = new Set(["draft", "recommend", "outside_limits", "high_risk"]);

/**
 * Decides a hand-off: approve, edit and approve (with the edited input), decline with a reason, or mark resolved.
 * - A recommendation (or high-risk or out-of-limits work) approved means a person does it: the agent never acts on it.
 * - A draft or low-confidence item approved goes ahead, after the policy check runs again.
 * - A missing connection, a tool error or a policy block approved is tried again (the policy is never bypassed).
 * Approvals without edits count towards earned autonomy; an edit or a decline starts the count again.
 */
export async function decideHandoff(actor: Actor, meta: Meta, input: { handoffId: string; decision: "approved" | "edited_approved" | "declined" | "resolved"; note?: string; edited?: Record<string, unknown> }): Promise<Result> {
  return asOwner(actor, "run.approve", async (q, tenantId) => {
    if (!["approved", "edited_approved", "declined", "resolved"].includes(input.decision)) return fail("Choose approve, edit, decline or resolve", "decision");
    const h = await R.handoff(q, tenantId, String(input.handoffId));
    if (!h) return fail(NOT_FOUND);
    if (h.status !== "pending") return fail("That has already been decided");
    const note = input.note ? String(input.note).trim().slice(0, 1000) : null;
    const t = h.taskId ? await R.task(q, tenantId, h.taskId, true) : null;
    if (input.decision === "edited_approved") {
      if (!t) return fail("There's nothing to edit on that item");
      const skill = getSkill(t.skill, t.skillVersion)!;
      const checked = checkInputs(skill, input.edited ?? {});
      if (!checked.ok) return fail(checked.error, "edited");
      await q.query("update agents.tasks set input = $3::jsonb, updated_at = now() where tenant_id = $1 and id = $2", [tenantId, t.id, JSON.stringify(checked.input)]);
    }
    await R.decideHandoff(q, tenantId, h.id, input.decision, actor.userId, note);
    await R.appendEvidence(q, { tenantId, agentId: h.agentId, taskId: h.taskId, handoffId: h.id, kind: "decided", action: t ? `${t.skill}.${t.action}` : null, approverId: actor.userId,
      recommendation: { decision: input.decision, reason: h.reason, note } });
    await audit(q, { action: "agent.handoff_decided", targetType: "handoff", targetId: h.id, reason: note, ...auditOf(meta), metadata: { decision: input.decision, queue: h.queue, reason: h.reason } });
    await publish(q, { type: "approval.decided", payload: { module: "agents", handoffId: h.id, agentId: h.agentId, decision: input.decision } });

    if (t) {
      const yes = input.decision === "approved" || input.decision === "edited_approved";
      if (input.decision === "declined") {
        await R.updateTask(q, tenantId, t.id, { status: "declined" });
        await publish(q, { type: "agent.task_finished", payload: { agentId: t.agentId, taskId: t.id, skill: t.skill, action: t.action, status: "declined" } });
      } else if (input.decision === "resolved" || (yes && PERSON_ACTS.has(h.reason))) {
        await R.updateTask(q, tenantId, t.id, { status: "done_by_person", ...(yes ? { approvedBy: actor.userId } : {}) });
        await publish(q, { type: "agent.task_finished", payload: { agentId: t.agentId, taskId: t.id, skill: t.skill, action: t.action, status: "done_by_person" } });
      } else if (yes) {
        await R.updateTask(q, tenantId, t.id, { status: "planned", ...(APPROVES_ACTION.has(h.reason) ? { approvedBy: actor.userId } : {}) });
        await R.enqueue(q, { tenantId, agentId: t.agentId, operation: "execute", taskId: t.id });
        if (h.reason === "no_connection" && h.tool) {
          const a = await R.agent(q, tenantId, h.agentId);
          const same = (a?.skills ?? []).flatMap((s) => (getSkill(s.key, s.version)?.actions ?? []).filter((x) => x.tool === h.tool).map((x) => ({ skill: s.key, action: x.key })));
          for (const id of await R.tasksWaitingOn(q, tenantId, h.agentId, same)) {
            if (id === t.id) continue;
            await R.updateTask(q, tenantId, id, { status: "planned" });
            await R.enqueue(q, { tenantId, agentId: h.agentId, operation: "execute", taskId: id });
          }
        }
      }
      if (COUNTS_FOR_AUTONOMY.has(h.reason) && input.decision !== "resolved") await countDecision(q, tenantId, t, yes ? input.decision === "edited_approved" : null, actor.userId);
    }
    return ok(input.decision === "declined" ? "Declined" : input.decision === "resolved" ? "Marked as handled" : "Approved");
  });
}

/** Updates earned-autonomy counters after a decision: `edited` true/false for an approval, null for a decline. */
async function countDecision(q: Queryable, tenantId: string, t: R.Task, edited: boolean | null, by: string): Promise<void> {
  const key = `${t.skill}.${t.action}`;
  const row = await R.autonomy(q, tenantId, t.agentId, key, true);
  const action = getAction(getSkill(t.skill, t.skillVersion)!, t.action);
  if (!row || !action) return;
  if (edited === null) {
    await R.saveAutonomy(q, tenantId, t.agentId, key, { level: row.level, cleanApprovals: 0, suggestedLevel: null }, by);
    return;
  }
  const s = await R.settings(q, tenantId);
  const next = afterApproval({ level: row.level, cleanApprovals: row.cleanApprovals, suggestedLevel: row.suggestedLevel }, { action, edited, unattendedSends: s.unattendedSends });
  await R.saveAutonomy(q, tenantId, t.agentId, key, next, by);
  if (next.suggestedLevel !== null && row.suggestedLevel === null) {
    await publish(q, { type: "agent.autonomy_suggested", payload: { agentId: t.agentId, action: key, level: next.suggestedLevel } });
  }
}

// ─── Undo and "Why did the agent do this?" ────────────────────────────────────────────────────────────────────────

/** Undoes a reversible action the agent took, within UNDO_WINDOW_MS, once. */
export async function undo(actor: Actor, meta: Meta, input: { taskId: string }): Promise<Result> {
  assertCan(actor, "run.manage", { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!;
  const pre = await withTenant(ctxOf(actor), async (q) => {
    const t = await R.task(q, tenantId, String(input.taskId));
    if (!t) return { error: NOT_FOUND } as const;
    const action = getAction(getSkill(t.skill, t.skillVersion)!, t.action)!;
    const tool = getTool(action.tool);
    if (t.status !== "done" || !t.undoToken || !tool?.undo) return { error: "That action can't be undone" } as const;
    if (!t.actedAt || now().getTime() - t.actedAt.getTime() > UNDO_WINDOW_MS) return { error: `It can only be undone within ${UNDO_WINDOW_MS / 60_000} minutes` } as const;
    return { t, tool, action } as const;
  });
  if ("error" in pre) return fail(pre.error!);
  await pre.tool.undo!({ tenantId, agentId: pre.t.agentId, taskId: pre.t.id }, pre.t.undoToken!);
  return withTenant(ctxOf(actor), async (q) => {
    const t = await R.task(q, tenantId, pre.t.id, true);
    if (!t || t.status !== "done") return fail("That action can't be undone");
    await R.updateTask(q, tenantId, t.id, { status: "undone", undoToken: null });
    await R.appendEvidence(q, { tenantId, agentId: t.agentId, taskId: t.id, kind: "undone", action: `${t.skill}.${t.action}`, approverId: actor.userId, tool: pre.action.tool });
    await audit(q, { action: "agent.undone", targetType: "task", targetId: t.id, ...auditOf(meta), metadata: { action: `${t.skill}.${t.action}` } });
    await publish(q, { type: "agent.task_finished", payload: { agentId: t.agentId, taskId: t.id, skill: t.skill, action: t.action, status: "undone" } });
    return ok("Undone");
  });
}

/** The answer to "Why did the agent do this?": the rule that applied, the data it used, its confidence and the checks. */
export type Explanation = {
  agentName: string; label: string; action: string; actionLabel: string; status: string;
  level: Level | null; mode: Mode | null; rule: string | null; reasons: string[]; confidence: number;
  data: { trigger: string; dataClasses: string[] }; policy: PolicyCheck[]; approvedBy: string | null;
  steps: { kind: string; at: Date }[];
};

/** Builds the "why" view for one task from its evidence log. */
export async function explain(actor: Actor, taskId: string): Promise<Result<Explanation>> {
  return asOwner(actor, "run.workspace", async (q, tenantId) => {
    const t = await R.task(q, tenantId, String(taskId));
    if (!t) return fail(NOT_FOUND);
    const a = await R.agent(q, tenantId, t.agentId);
    const action = getAction(getSkill(t.skill, t.skillVersion)!, t.action);
    const ev = await R.evidenceFor(q, tenantId, t.id);
    const lastPolicy = [...ev].reverse().find((e) => e.policy)?.policy ?? null;
    const proposed = ev.find((e) => e.kind === "proposed" || e.kind === "observed");
    const approver = ev.find((e) => e.kind === "acted")?.approverId ?? t.approvedBy ?? null;
    return ok("Why", {
      agentName: a?.name ?? "Agent", label: AGENT_LABEL, action: `${t.skill}.${t.action}`, actionLabel: action?.label ?? t.action, status: t.status,
      level: t.level, mode: t.mode, rule: t.level !== null && t.mode ? ruleText(t.level, t.mode) : null,
      reasons: Array.isArray(proposed?.recommendation?.reasons) ? (proposed!.recommendation!.reasons as string[]) : [],
      confidence: t.confidence, data: { trigger: t.triggerKind, dataClasses: t.dataClasses }, policy: lastPolicy?.checks ?? [], approvedBy: approver,
      steps: ev.map((e) => ({ kind: e.kind, at: e.createdAt })),
    });
  });
}

// ─── Consent (from channels and forms; system only) ───────────────────────────────────────────────────────────────

const Consent = z.object({ e164: z.string().regex(/^\+[1-9]\d{7,14}$/).optional(), email: z.string().email().max(254).optional(),
  channels: z.array(z.enum(["phone", "sms", "whatsapp", "email"])).min(1).max(4), source: z.string().min(1).max(200) }).refine((c) => c.e164 || c.email, "A number or an email is needed");

/** Records a person's express consent to calls or texts, keeping only a fingerprint of their number or email. */
export async function recordConsent(tenantId: string, input: z.input<typeof Consent>): Promise<Result> {
  const c = Consent.safeParse(input);
  if (!c.success) return fail(c.error.issues[0]?.message ?? "That consent isn't valid");
  return withSystem(tenantId, async (q) => {
    for (const h of [c.data.e164 ? hashSubject("phone", c.data.e164) : null, c.data.email ? hashSubject("email", c.data.email) : null]) {
      if (h) await R.grantConsent(q, tenantId, h, c.data.channels, c.data.source);
    }
    await audit(q, { action: "agent.consent_recorded", metadata: { channels: c.data.channels, source: c.data.source.slice(0, 80) } });
    return ok("Consent recorded");
  });
}

/** Withdraws consent (a STOP reply, or the person asked). */
export async function revokeConsent(tenantId: string, input: { e164?: string; email?: string; channels: ("phone" | "sms" | "whatsapp" | "email")[] }): Promise<Result> {
  return withSystem(tenantId, async (q) => {
    for (const h of [input.e164 ? hashSubject("phone", input.e164) : null, input.email ? hashSubject("email", input.email) : null]) {
      if (h) await R.revokeConsent(q, tenantId, h, input.channels);
    }
    await audit(q, { action: "agent.consent_revoked", metadata: { channels: input.channels } });
    return ok("Consent withdrawn");
  });
}

// ─── Platform (super admin) ───────────────────────────────────────────────────────────────────────────────────────

/** Sets the first name agents get in an industry (always shown with "AI agent"). Agents already hired keep theirs. */
export async function setAgentName(actor: Actor, meta: Meta, input: { industry: string; firstName: string }): Promise<Result> {
  assertCan(actor, "platform.agents");
  const first = String(input.firstName ?? "").trim();
  if (!/^[A-Z][a-z]{1,19}$/.test(first)) return fail("Use one first name with a capital letter, like Lawrence", "firstName");
  const industry = String(input.industry ?? "").trim();
  if (!industry || industry.length > 60) return fail("Choose an industry", "industry");
  return withPlatform({ userId: actor.userId }, async (q) => {
    await R.setName(q, industry, first, actor.userId);
    await audit(q, { action: "agent.name_changed", tenantId: null, targetType: "industry", targetId: industry, ...auditOf(meta), metadata: { firstName: first } });
    return ok("Saved");
  });
}

/** Records whether an outside model or vendor has a signed BAA, or is a model we host in the US. Console only. */
export async function setProviderCompliance(actor: Actor, meta: Meta, input: { key: string; kind?: "model" | "vendor"; hosting: "outside" | "self_hosted_us"; baaSigned: boolean; note?: string }): Promise<Result> {
  assertCan(actor, "platform.agents");
  if (!/^[a-z0-9_]{1,40}$/.test(String(input.key))) return fail("Use the provider's key", "key");
  if (input.hosting !== "outside" && input.hosting !== "self_hosted_us") return fail("Choose where it is hosted", "hosting");
  return withPlatform({ userId: actor.userId }, async (q) => {
    await R.setCompliance(q, { key: input.key, kind: input.kind === "vendor" ? "vendor" : "model", hosting: input.hosting, baaSigned: input.baaSigned === true, note: input.note?.slice(0, 300) ?? null }, actor.userId);
    await audit(q, { action: "agent.provider_compliance_changed", tenantId: null, targetType: "provider", targetId: input.key, ...auditOf(meta), metadata: { hosting: input.hosting, baaSigned: input.baaSigned === true } });
    return ok("Saved");
  });
}

/**
 * Masks text before it goes to any model outside the platform (Stage 3's voice engine and model calls use this).
 * `masked` is true only when Presidio ran; the policy check refuses personal data to an outside model otherwise.
 */
export async function maskForModel(text: string): ReturnType<typeof maskForOutsideModel> {
  return maskForOutsideModel(text, await currentMasker(assistantServiceToken));
}

/** Whether the business has Run on and the agent exists (for channels deciding where an inbound message goes). */
export async function agentIsWorking(tenantId: string, agentId: string): Promise<boolean> {
  return withSystem(tenantId, async (q) => (await runIsOn(q, tenantId)) && (await R.agent(q, tenantId, agentId))?.status === "active");
}
