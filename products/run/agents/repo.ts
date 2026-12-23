/**
 * Every SQL statement on the agents schema. Only this module runs SQL on `agents.*` (tests/architecture/module-boundaries).
 * Each function takes the caller's transaction, so row-level security decides which business's rows it sees.
 */

import { createHash } from "node:crypto";
import type { Queryable } from "@/shared/db/client";
import { DEFAULT_LIMITS, Limits, type Level, type Sensitivity } from "./types";
import type { Mode } from "./autonomy";
import type { PolicyResult } from "./policy";

/** A hired agent. */
export type Agent = { id: string; tenantId: string; name: string; industry: string; result: string; skills: { key: string; version: string }[]; limits: Limits; status: "active" | "paused" | "retired"; createdAt: Date };
type AgentRow = { id: string; tenant_id: string; display_name: string; industry: string; result: string; skills: { key: string; version: string }[]; limits: unknown; status: Agent["status"]; created_at: Date };
const toAgent = (r: AgentRow): Agent => {
  const l = Limits.safeParse(r.limits);
  return { id: r.id, tenantId: r.tenant_id, name: r.display_name, industry: r.industry, result: r.result, skills: r.skills, limits: l.success ? l.data : DEFAULT_LIMITS, status: r.status, createdAt: r.created_at };
};

/** Company-wide switches. */
export type Settings = { unattendedSends: boolean; paused: boolean };

/** Reads a business's switches, creating the default row (everything off) the first time. */
export async function settings(q: Queryable, tenantId: string): Promise<Settings> {
  await q.query("insert into agents.settings(tenant_id) values ($1) on conflict do nothing", [tenantId]);
  const r = await q.query<{ unattended_sends: boolean; paused: boolean }>("select unattended_sends, paused from agents.settings where tenant_id = $1", [tenantId]);
  return { unattendedSends: r.rows[0].unattended_sends, paused: r.rows[0].paused };
}
/** Turns unattended sending on or off. */
export async function setUnattended(q: Queryable, tenantId: string, on: boolean, by: string): Promise<void> {
  await q.query("update agents.settings set unattended_sends = $2, updated_at = now(), updated_by = $3 where tenant_id = $1", [tenantId, on, by]);
}
/** Pauses or resumes the whole business. */
export async function setCompanyPaused(q: Queryable, tenantId: string, paused: boolean, by: string): Promise<void> {
  await q.query(`update agents.settings set paused = $2, paused_at = case when $2 then now() else null end, paused_by = case when $2 then $3::uuid else null end,
    updated_at = now(), updated_by = $3 where tenant_id = $1`, [tenantId, paused, by]);
}

/** The first name the platform gives agents in an industry. */
export async function nameFor(q: Queryable, industry: string): Promise<string | null> {
  return (await q.query<{ first_name: string }>("select first_name from agents.names where industry = $1", [industry])).rows[0]?.first_name ?? null;
}
/** Sets an industry's agent first name (platform only, enforced by RLS). */
export async function setName(q: Queryable, industry: string, firstName: string, by: string): Promise<void> {
  await q.query(`insert into agents.names(industry, first_name, updated_by) values ($1, $2, $3)
    on conflict (industry) do update set first_name = excluded.first_name, updated_at = now(), updated_by = excluded.updated_by`, [industry, firstName, by]);
}

/** A provider's compliance record. */
export type Compliance = { key: string; kind: "model" | "vendor"; hosting: "outside" | "self_hosted_us"; baaSigned: boolean };
/** Reads one provider's compliance record (platform or system only). */
export async function compliance(q: Queryable, key: string): Promise<Compliance | null> {
  const r = await q.query<{ key: string; kind: Compliance["kind"]; hosting: Compliance["hosting"]; baa_signed: boolean }>("select key, kind, hosting, baa_signed from agents.provider_compliance where key = $1", [key]);
  const x = r.rows[0];
  return x ? { key: x.key, kind: x.kind, hosting: x.hosting, baaSigned: x.baa_signed } : null;
}
/** Records a provider's hosting and BAA status (platform only). */
export async function setCompliance(q: Queryable, c: Compliance & { note: string | null }, by: string): Promise<void> {
  await q.query(`insert into agents.provider_compliance(key, kind, hosting, baa_signed, baa_signed_at, note, updated_by) values ($1,$2,$3,$4, case when $4 then current_date end, $5, $6)
    on conflict (key) do update set kind = excluded.kind, hosting = excluded.hosting, baa_signed = excluded.baa_signed,
      baa_signed_at = case when excluded.baa_signed then coalesce(agents.provider_compliance.baa_signed_at, current_date) end,
      note = excluded.note, updated_at = now(), updated_by = excluded.updated_by`, [c.key, c.kind, c.hosting, c.baaSigned, c.note, by]);
}

/** Creates a hired agent and returns its id. */
export async function insertAgent(q: Queryable, a: { tenantId: string; name: string; industry: string; result: string; skills: { key: string; version: string }[]; limits: Limits; by: string }): Promise<string> {
  const r = await q.query<{ id: string }>(`insert into agents.hired(tenant_id, display_name, industry, result, skills, limits, created_by)
    values ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7) returning id`, [a.tenantId, a.name, a.industry, a.result, JSON.stringify(a.skills), JSON.stringify(a.limits), a.by]);
  return r.rows[0].id;
}
/** One agent of the business, or null. */
export async function agent(q: Queryable, tenantId: string, id: string): Promise<Agent | null> {
  if (!isUuid(id)) return null;
  const r = await q.query<AgentRow>("select * from agents.hired where tenant_id = $1 and id = $2", [tenantId, id]);
  return r.rows[0] ? toAgent(r.rows[0]) : null;
}
/** The business's agents, oldest first. */
export async function agents(q: Queryable, tenantId: string): Promise<Agent[]> {
  return (await q.query<AgentRow>("select * from agents.hired where tenant_id = $1 and status <> 'retired' order by created_at", [tenantId])).rows.map(toAgent);
}
/** Saves an agent's limits. */
export async function setLimits(q: Queryable, tenantId: string, id: string, limits: Limits): Promise<boolean> {
  return ((await q.query("update agents.hired set limits = $3::jsonb, updated_at = now() where tenant_id = $1 and id = $2", [tenantId, id, JSON.stringify(limits)])).rowCount ?? 0) > 0;
}
/** Pauses or resumes one agent. */
export async function setAgentStatus(q: Queryable, tenantId: string, id: string, status: "active" | "paused"): Promise<boolean> {
  return ((await q.query("update agents.hired set status = $3, updated_at = now() where tenant_id = $1 and id = $2 and status <> 'retired'", [tenantId, id, status])).rowCount ?? 0) > 0;
}

/** One action's autonomy row. */
export type AutonomyRow = { action: string; actionClass: string; sends: boolean; ceiling: Level; level: Level; cleanApprovals: number; suggestedLevel: Level | null };
type ARow = { action: string; action_class: string; sends: boolean; ceiling: number; level: number; clean_approvals: number; suggested_level: number | null };
const toA = (r: ARow): AutonomyRow => ({ action: r.action, actionClass: r.action_class, sends: r.sends, ceiling: r.ceiling as Level, level: r.level as Level, cleanApprovals: r.clean_approvals, suggestedLevel: r.suggested_level as Level | null });

/** Creates the autonomy rows for a new agent. */
export async function insertAutonomy(q: Queryable, tenantId: string, agentId: string, rows: { action: string; actionClass: string; sends: boolean; ceiling: Level; level: Level }[], by: string): Promise<void> {
  await q.query(`insert into agents.autonomy(tenant_id, agent_id, action, action_class, sends, ceiling, level, updated_by)
    select $1, $2, x.action, x.action_class, x.sends, x.ceiling, x.level, $4 from jsonb_to_recordset($3::jsonb) as x(action text, action_class text, sends boolean, ceiling smallint, level smallint)`,
    [tenantId, agentId, JSON.stringify(rows.map((r) => ({ action: r.action, action_class: r.actionClass, sends: r.sends, ceiling: r.ceiling, level: r.level }))), by]);
}
/** One action's autonomy, locked for update when `lock` is set. */
export async function autonomy(q: Queryable, tenantId: string, agentId: string, action: string, lock = false): Promise<AutonomyRow | null> {
  const r = await q.query<ARow>(`select action, action_class, sends, ceiling, level, clean_approvals, suggested_level from agents.autonomy
    where tenant_id = $1 and agent_id = $2 and action = $3${lock ? " for update" : ""}`, [tenantId, agentId, action]);
  return r.rows[0] ? toA(r.rows[0]) : null;
}
/** Every action's autonomy for an agent. */
export async function autonomyFor(q: Queryable, tenantId: string, agentId: string): Promise<AutonomyRow[]> {
  return (await q.query<ARow>("select action, action_class, sends, ceiling, level, clean_approvals, suggested_level from agents.autonomy where tenant_id = $1 and agent_id = $2 order by action", [tenantId, agentId])).rows.map(toA);
}
/** Saves an action's level and counters. */
export async function saveAutonomy(q: Queryable, tenantId: string, agentId: string, action: string, s: { level: Level; cleanApprovals: number; suggestedLevel: Level | null; stepDownReason?: string | null }, by: string): Promise<void> {
  await q.query(`update agents.autonomy set level = $4, clean_approvals = $5, suggested_level = $6,
      stepped_down_at = case when $7::text is null then stepped_down_at else now() end, step_down_reason = coalesce($7, step_down_reason), updated_at = now(), updated_by = $8
    where tenant_id = $1 and agent_id = $2 and action = $3`, [tenantId, agentId, action, s.level, s.cleanApprovals, s.suggestedLevel, s.stepDownReason ?? null, by]);
}
/** Pulls every send above Draft back to Draft (unattended sending turned off). Returns the rows changed. */
export async function sendsBackToDraft(q: Queryable, tenantId: string, by: string): Promise<{ agentId: string; action: string; from: number }[]> {
  const r = await q.query<{ agent_id: string; action: string; from_level: number }>(`with c as (select agent_id, action, level from agents.autonomy where tenant_id = $1 and sends and level > 2 for update)
    update agents.autonomy a set level = 2, suggested_level = null, updated_at = now(), updated_by = $2 from c
    where a.tenant_id = $1 and a.agent_id = c.agent_id and a.action = c.action returning a.agent_id, a.action, c.level from_level`, [tenantId, by]);
  return r.rows.map((x) => ({ agentId: x.agent_id, action: x.action, from: x.from_level }));
}
/** Clears suggestions for sends (while unattended sending is off they can't be accepted). */
export async function clearSendSuggestions(q: Queryable, tenantId: string): Promise<void> {
  await q.query("update agents.autonomy set suggested_level = null where tenant_id = $1 and sends and suggested_level > 2", [tenantId]);
}

/** A task as stored. */
export type Task = {
  id: string; tenantId: string; agentId: string; runId: string | null; triggerKind: "plan" | "event" | "person"; skill: string; skillVersion: string; action: string;
  input: Record<string, unknown>; target: { e164?: string | null; email?: string | null; country?: string | null } | null; inbound: boolean;
  amountCents: number | null; discountPct: number | null; dataClasses: Sensitivity[]; confidence: number; status: string;
  level: Level | null; mode: Mode | null; undoToken: string | null; approvedBy: string | null; approvedAt: Date | null; actedAt: Date | null; createdAt: Date;
};
type TRow = { id: string; tenant_id: string; agent_id: string; run_id: string | null; trigger_kind: Task["triggerKind"]; skill: string; skill_version: string; action: string; input: Record<string, unknown>;
  target: Task["target"]; inbound: boolean; amount_cents: string | null; discount_pct: string | null; data_classes: Sensitivity[]; confidence: string; status: string; level: number | null; mode: Mode | null;
  undo_token: string | null; approved_by: string | null; approved_at: Date | null; acted_at: Date | null; created_at: Date };
const toT = (r: TRow): Task => ({ id: r.id, tenantId: r.tenant_id, agentId: r.agent_id, runId: r.run_id, triggerKind: r.trigger_kind, skill: r.skill, skillVersion: r.skill_version, action: r.action,
  input: r.input, target: r.target, inbound: r.inbound, amountCents: r.amount_cents == null ? null : Number(r.amount_cents), discountPct: r.discount_pct == null ? null : Number(r.discount_pct),
  dataClasses: r.data_classes, confidence: Number(r.confidence), status: r.status, level: r.level as Level | null, mode: r.mode, undoToken: r.undo_token, approvedBy: r.approved_by, approvedAt: r.approved_at,
  actedAt: r.acted_at, createdAt: r.created_at });

/** Creates a task and returns its id. */
export async function insertTask(q: Queryable, t: Omit<Task, "id" | "status" | "level" | "mode" | "undoToken" | "approvedBy" | "approvedAt" | "actedAt" | "createdAt"> & { targetHashes: string[] }): Promise<string> {
  const r = await q.query<{ id: string }>(`insert into agents.tasks(tenant_id, agent_id, run_id, trigger_kind, skill, skill_version, action, input, target, target_hashes, inbound, amount_cents, discount_pct, data_classes, confidence)
    values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::text[],$11,$12,$13,$14::text[],$15) returning id`,
    [t.tenantId, t.agentId, t.runId, t.triggerKind, t.skill, t.skillVersion, t.action, JSON.stringify(t.input), t.target ? JSON.stringify(t.target) : null, t.targetHashes, t.inbound, t.amountCents, t.discountPct, t.dataClasses, t.confidence]);
  return r.rows[0].id;
}
/** One task of the business, locked for update when `lock` is set. */
export async function task(q: Queryable, tenantId: string, id: string, lock = false): Promise<Task | null> {
  if (!isUuid(id)) return null;
  const r = await q.query<TRow>(`select * from agents.tasks where tenant_id = $1 and id = $2${lock ? " for update" : ""}`, [tenantId, id]);
  return r.rows[0] ? toT(r.rows[0]) : null;
}
/** Moves a task along. Only the fields given change. */
export async function updateTask(q: Queryable, tenantId: string, id: string, p: Partial<{ status: string; level: Level; mode: Mode; result: Record<string, unknown> | null; undoToken: string | null; approvedBy: string; actedAt: Date }>): Promise<void> {
  await q.query(`update agents.tasks set status = coalesce($3, status), level = coalesce($4, level), mode = coalesce($5, mode),
      result = case when $6::boolean then $7::jsonb else result end, undo_token = case when $8::boolean then $9 else undo_token end,
      approved_by = coalesce($10, approved_by), approved_at = case when $10::uuid is null then approved_at else now() end,
      acted_at = coalesce($11::timestamptz, acted_at), updated_at = now()
    where tenant_id = $1 and id = $2`,
    [tenantId, id, p.status ?? null, p.level ?? null, p.mode ?? null, "result" in p, p.result ? JSON.stringify(p.result) : null, "undoToken" in p, p.undoToken ?? null, p.approvedBy ?? null, p.actedAt ?? null]);
}

/** Starts a planning run. */
export async function insertRun(q: Queryable, tenantId: string, agentId: string, trigger: string): Promise<string> {
  return (await q.query<{ id: string }>("insert into agents.runs(tenant_id, agent_id, trigger) values ($1,$2,$3) returning id", [tenantId, agentId, trigger])).rows[0].id;
}
/** Finishes a planning run with the planner's name and a small summary of what it planned. */
export async function finishRun(q: Queryable, tenantId: string, id: string, o: { planner: string; state: Record<string, unknown>; error?: string | null }): Promise<void> {
  await q.query("update agents.runs set status = $3, planner = $4, state = $5::jsonb, error = $6, finished_at = now() where tenant_id = $1 and id = $2",
    [tenantId, id, o.error ? "failed" : "done", o.planner, JSON.stringify(o.state), o.error ?? null]);
}

/** A hand-off to a person. */
export type Handoff = { id: string; agentId: string; taskId: string | null; queue: "approvals" | "specialist"; reason: string; tool: string | null; summary: string; status: string; createdAt: Date };
type HRow = { id: string; agent_id: string; task_id: string | null; queue: Handoff["queue"]; reason: string; tool: string | null; summary: string; status: string; created_at: Date };
const toH = (r: HRow): Handoff => ({ id: r.id, agentId: r.agent_id, taskId: r.task_id, queue: r.queue, reason: r.reason, tool: r.tool, summary: r.summary, status: r.status, createdAt: r.created_at });

/**
 * Files a hand-off. A missing connection is asked about once per agent and tool: when one is already waiting, returns
 * that one with `existing: true` instead of filing another.
 */
export async function insertHandoff(q: Queryable, h: { tenantId: string; agentId: string; taskId: string | null; queue: Handoff["queue"]; reason: string; tool: string | null; summary: string }): Promise<{ id: string; existing: boolean }> {
  if (h.reason === "no_connection") {
    const ex = await q.query<{ id: string }>("select id from agents.handoffs where tenant_id = $1 and agent_id = $2 and tool = $3 and reason = 'no_connection' and status = 'pending'", [h.tenantId, h.agentId, h.tool]);
    if (ex.rows[0]) return { id: ex.rows[0].id, existing: true };
  }
  const r = await q.query<{ id: string }>(`insert into agents.handoffs(tenant_id, agent_id, task_id, queue, reason, tool, summary) values ($1,$2,$3,$4,$5,$6,$7) returning id`,
    [h.tenantId, h.agentId, h.taskId, h.queue, h.reason, h.tool, h.summary.slice(0, 500)]);
  return { id: r.rows[0].id, existing: false };
}
/** One hand-off, locked for update. */
export async function handoff(q: Queryable, tenantId: string, id: string): Promise<Handoff | null> {
  if (!isUuid(id)) return null;
  const r = await q.query<HRow>("select id, agent_id, task_id, queue, reason, tool, summary, status, created_at from agents.handoffs where tenant_id = $1 and id = $2 for update", [tenantId, id]);
  return r.rows[0] ? toH(r.rows[0]) : null;
}
/** Records a person's decision. */
export async function decideHandoff(q: Queryable, tenantId: string, id: string, status: string, by: string, note: string | null): Promise<void> {
  await q.query("update agents.handoffs set status = $3, decided_by = $4, decided_at = now(), note = $5 where tenant_id = $1 and id = $2 and status = 'pending'", [tenantId, id, status, by, note]);
}
/** Waiting hand-offs, newest first, with the agent's name. */
export async function pendingHandoffs(q: Queryable, tenantId: string): Promise<(Handoff & { agentName: string })[]> {
  const r = await q.query<HRow & { display_name: string }>(`select h.id, h.agent_id, h.task_id, h.queue, h.reason, h.tool, h.summary, h.status, h.created_at, a.display_name
    from agents.handoffs h join agents.hired a on a.tenant_id = h.tenant_id and a.id = h.agent_id where h.tenant_id = $1 and h.status = 'pending' order by h.created_at desc limit 200`, [tenantId]);
  return r.rows.map((x) => ({ ...toH(x), agentName: x.display_name }));
}
/** Tasks waiting on a missing-connection hand-off, so resolving it picks them all up. */
export async function tasksWaitingOn(q: Queryable, tenantId: string, agentId: string, skillActions: { skill: string; action: string }[]): Promise<string[]> {
  if (!skillActions.length) return [];
  const r = await q.query<{ id: string }>(`select id from agents.tasks where tenant_id = $1 and agent_id = $2 and status in ('waiting_connection','handed_off')
    and (skill, action) in (select * from unnest($3::text[], $4::text[]))`, [tenantId, agentId, skillActions.map((s) => s.skill), skillActions.map((s) => s.action)]);
  return r.rows.map((x) => x.id);
}

/** One evidence entry as written. */
export type EvidenceEntry = {
  tenantId: string; agentId: string; taskId?: string | null; handoffId?: string | null;
  kind: "observed" | "proposed" | "blocked" | "deferred" | "handed_off" | "decided" | "acted" | "failed" | "undone" | "incident" | "autonomy" | "paused" | "resumed";
  action?: string | null; level?: Level | null; mode?: Mode | null; confidence?: number | null;
  recommendation?: Record<string, unknown> | null; evidence?: Record<string, unknown> | null; policy?: PolicyResult | null;
  approverId?: string | null; tool?: string | null; toolInput?: Record<string, unknown> | null; result?: Record<string, unknown> | null;
};
/** A stored evidence entry. */
export type EvidenceRow = { id: number; kind: string; action: string | null; level: Level | null; mode: Mode | null; confidence: number | null; recommendation: Record<string, unknown> | null;
  evidence: Record<string, unknown> | null; policy: PolicyResult | null; approverId: string | null; tool: string | null; result: Record<string, unknown> | null; createdAt: Date };

/** A digest of a tool's input: proves what was sent without storing it (it can hold personal details). */
export const digest = (input: Record<string, unknown>): string => createHash("sha256").update(JSON.stringify(input)).digest("hex");

/** Appends one entry to the evidence log. */
export async function appendEvidence(q: Queryable, e: EvidenceEntry): Promise<void> {
  await q.query(`insert into agents.evidence(tenant_id, agent_id, task_id, handoff_id, kind, action, level, mode, confidence, recommendation, evidence, policy, approver_id, tool, tool_input_digest, result)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12::jsonb,$13,$14,$15,$16::jsonb)`,
    [e.tenantId, e.agentId, e.taskId ?? null, e.handoffId ?? null, e.kind, e.action ?? null, e.level ?? null, e.mode ?? null, e.confidence ?? null,
     e.recommendation ? JSON.stringify(e.recommendation) : null, e.evidence ? JSON.stringify(e.evidence) : null, e.policy ? JSON.stringify(e.policy) : null,
     e.approverId ?? null, e.tool ?? null, e.toolInput ? digest(e.toolInput) : null, e.result ? JSON.stringify(e.result) : null]);
}
/** A task's evidence, oldest first. */
export async function evidenceFor(q: Queryable, tenantId: string, taskId: string): Promise<EvidenceRow[]> {
  const r = await q.query<{ id: string; kind: string; action: string | null; level: number | null; mode: Mode | null; confidence: string | null; recommendation: Record<string, unknown> | null;
    evidence: Record<string, unknown> | null; policy: PolicyResult | null; approver_id: string | null; tool: string | null; result: Record<string, unknown> | null; created_at: Date }>(
    "select id, kind, action, level, mode, confidence, recommendation, evidence, policy, approver_id, tool, result, created_at from agents.evidence where tenant_id = $1 and task_id = $2 order by id", [tenantId, taskId]);
  return r.rows.map((x) => ({ id: Number(x.id), kind: x.kind, action: x.action, level: x.level as Level | null, mode: x.mode, confidence: x.confidence == null ? null : Number(x.confidence),
    recommendation: x.recommendation, evidence: x.evidence, policy: x.policy, approverId: x.approver_id, tool: x.tool, result: x.result, createdAt: x.created_at }));
}

/** Records express consent for some channels (upsert; a new grant clears an earlier revocation). */
export async function grantConsent(q: Queryable, tenantId: string, subjectHash: string, channels: string[], source: string): Promise<void> {
  await q.query(`insert into agents.consents(tenant_id, subject_hash, channel, source) select $1, $2, c, $4 from unnest($3::text[]) c
    on conflict (tenant_id, subject_hash, channel) do update set source = excluded.source, granted_at = now(), revoked_at = null`, [tenantId, subjectHash, channels, source]);
}
/** Withdraws consent for some channels. */
export async function revokeConsent(q: Queryable, tenantId: string, subjectHash: string, channels: string[]): Promise<void> {
  await q.query("update agents.consents set revoked_at = now() where tenant_id = $1 and subject_hash = $2 and channel = any($3::text[]) and revoked_at is null", [tenantId, subjectHash, channels]);
}
/** Whether any of the fingerprints has live express consent for the channel. */
export async function hasConsent(q: Queryable, tenantId: string, hashes: string[], channel: string): Promise<boolean> {
  if (!hashes.length) return false;
  return (await q.query("select 1 from agents.consents where tenant_id = $1 and subject_hash = any($2::text[]) and channel = $3 and revoked_at is null limit 1", [tenantId, hashes, channel])).rows.length > 0;
}

// ─── The queue ────────────────────────────────────────────────────────────────────────────────────────────────────

/** A claimed job. */
export type Job = { id: number; tenantId: string; agentId: string; runId: string | null; taskId: string | null; operation: "plan" | "execute"; attempts: number; maxAttempts: number };

/** Queues a job (in the caller's transaction, so it exists only if the change commits). */
export async function enqueue(q: Queryable, j: { tenantId: string; agentId: string; operation: "plan" | "execute"; runId?: string | null; taskId?: string | null; runAfter?: Date | null }): Promise<void> {
  await q.query("insert into agents.jobs(tenant_id, agent_id, operation, run_id, task_id, run_after) values ($1,$2,$3,$4,$5, coalesce($6, now()))",
    [j.tenantId, j.agentId, j.operation, j.runId ?? null, j.taskId ?? null, j.runAfter ?? null]);
}
/**
 * Claims the next due job (skip locked, so several runners never take the same one). `skipTenants` are the businesses
 * whose AI agents are switched off: their jobs wait in the queue, untouched, until the switch is back on.
 */
export async function claim(q: Queryable, onlyTenants: string[] | null, skipTenants: string[] = []): Promise<Job | null> {
  const r = await q.query<{ id: string; tenant_id: string; agent_id: string; run_id: string | null; task_id: string | null; operation: Job["operation"]; attempts: number; max_attempts: number }>(
    `update agents.jobs set status = 'running', attempts = attempts + 1, started_at = now() where id = (
       select id from agents.jobs where status = 'queued' and run_after <= now() and ($1::uuid[] is null or tenant_id = any($1::uuid[])) and tenant_id <> all($2::uuid[])
       order by run_after, id limit 1 for update skip locked)
     returning id, tenant_id, agent_id, run_id, task_id, operation, attempts, max_attempts`, [onlyTenants, skipTenants]);
  const j = r.rows[0];
  return j ? { id: Number(j.id), tenantId: j.tenant_id, agentId: j.agent_id, runId: j.run_id, taskId: j.task_id, operation: j.operation, attempts: j.attempts, maxAttempts: j.max_attempts } : null;
}
/** Marks a job done. */
export async function jobDone(q: Queryable, id: number): Promise<void> {
  await q.query("update agents.jobs set status = 'done', finished_at = now(), last_error = null where id = $1", [id]);
}
/** Puts a job back for later without counting it as a try (paused, or deferred to calling hours). */
export async function jobLater(q: Queryable, id: number, at: Date): Promise<void> {
  await q.query("update agents.jobs set status = 'queued', attempts = 0, started_at = null, run_after = $2 where id = $1", [id, at]);
}
/** A failed try: back off and try again, or fail for good once tries are used up. Returns true when final. */
export async function jobFailed(q: Queryable, id: number, error: string, retryMs: number): Promise<boolean> {
  const r = await q.query<{ status: string }>(`update agents.jobs set status = case when attempts >= max_attempts then 'failed' else 'queued' end,
    run_after = now() + make_interval(secs => least(3600, ($3::double precision / 1000) * power(2, attempts - 1))), last_error = $2,
    finished_at = case when attempts >= max_attempts then now() else null end where id = $1 returning status`, [id, error.slice(0, 300), retryMs]);
  return r.rows[0]?.status === "failed";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Whether a string is a uuid (ids from a request are checked before they reach SQL). */
export const isUuid = (s: unknown): s is string => typeof s === "string" && UUID.test(s);
