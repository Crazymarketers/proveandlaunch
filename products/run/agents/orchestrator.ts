/**
 * The department head: plans each hired agent's work from its result and moves every task to an end a person can see.
 *
 * Durable by design: all state is in our own database (agents.runs, agents.tasks) and every step is a job in agents.jobs,
 * claimed by the scheduled runner with skip locked and retried with back-off. The planner (./planner.ts: our LangGraph
 * service, or the built-in plan) only proposes tasks; this file decides what happens to each one:
 *
 *   policy check (./policy.ts) → autonomy (./autonomy.ts) → confidence and risk → act, defer, or hand to a person
 *
 * - observe: recorded in the evidence log, nothing done (baseline weeks, Stage 5);
 * - blocked by policy: to the specialist queue with the reason; the tool is never called;
 * - low confidence: to the specialist queue; high risk or Recommend/Draft: to Approvals;
 * - act: the tool runs (after the policy check again, right before the call); a calling-hours deferral waits and retries;
 * - no connection for the tool: to the specialist queue once per tool; later tasks wait on that same hand-off;
 * - a tool that keeps failing: to the specialist queue, and the action steps down one level.
 *
 * Every step appends to the evidence log in the same transaction as the change. Pausing (company or agent) holds jobs
 * without losing them. Nothing is dropped: products/run/tests/agents/orchestrator.test.ts checks every task ends with evidence and,
 * if it waits for a person, a hand-off.
 */

import { getTenant, tenantsWithoutPart } from "@/platform/identity";
import { assistantServiceToken } from "@/platform/integrations";
import { hashSubject, isOptedOut } from "@/platform/privacy";
import { SYSTEM_USER_ID, withPlatform, withSystem } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { publish } from "@/shared/events/outbox";
import { audit } from "@/shared/security/audit";
import { afterIncident, decide } from "./autonomy";
import { checkPolicy, type PolicyResult } from "./policy";
import { builtinPlanner, currentPlanner, type PlanInput, type TaskSpec } from "./planner";
import { checkInputs, getAction, getSkill, type SkillAction } from "./skills";
import { getTool } from "./tools";
import { MIN_CONFIDENCE, type Destination, type Sensitivity } from "./types";
import * as R from "./repo";

let clock: () => Date = () => new Date();
/** Replaces the clock the policy and autonomy checks use (tests only). Null restores the real one. */
export function setClockForTests(c: (() => Date) | null): void { clock = c ?? (() => new Date()); }
/** The current time as the agents module sees it. */
export const now = (): Date => clock();

let jobTenants: string[] | null = null;
/** Limits the job runner to some businesses (tests only, so parallel test files don't take each other's jobs). */
export function setJobTenantsForTests(ids: string[] | null): void { jobTenants = ids; }

/** How long a held job waits before it looks again while the business or agent is paused. */
const PAUSE_RECHECK_MS = 5 * 60_000;
/** The first retry delay for a failing job; it doubles each try, up to an hour. */
const RETRY_MS = 30_000;

const asPlatform = <T>(fn: (q: Queryable) => Promise<T>) => withPlatform({ userId: SYSTEM_USER_ID }, fn);
const log = (msg: string, f: Record<string, unknown>) => console.error(JSON.stringify({ level: "error", msg, ...f }));
const clean = (e: unknown) => String(e instanceof Error ? e.message : e).replace(/[^\s@]+@[^\s@]+/g, "[email]").replace(/\+?\d[\d\s().-]{7,}\d/g, "[number]").slice(0, 300);

/** Whether the business has Run switched on (read inside its own transaction). */
export async function runIsOn(q: Queryable, tenantId: string): Promise<boolean> {
  const t = await getTenant(q, tenantId);
  return !!t && t.products.run === true && t.status !== "suspended" && t.status !== "deleted";
}

/** A task asked for by a channel or another module (Stage 3 channels call this when a text or call comes in). */
export type TaskRequest = {
  agentId: string;
  skill: string;
  action: string;
  input: Record<string, unknown>;
  confidence: number;
  target?: { e164?: string | null; email?: string | null; country?: string | null } | null;
  /** True when the person contacted the business first (a reply inside their conversation). */
  inbound?: boolean;
  amountCents?: number | null;
  discountPct?: number | null;
  /** Extra data classes this task carries beyond the action's usual ones (for example health). */
  dataClasses?: Sensitivity[];
};

type Fail = { ok: false; error: string };
type Ok<T> = { ok: true; data: T };

/** Checks a request against the agent's own skill versions and creates the task (in the caller's transaction). */
async function createTask(q: Queryable, tenantId: string, a: R.Agent, req: TaskRequest, kind: "plan" | "event" | "person", runId: string | null): Promise<Ok<{ taskId: string }> | Fail> {
  const owned = a.skills.find((s) => s.key === req.skill);
  const skill = owned ? getSkill(owned.key, owned.version) : undefined;
  const action = skill ? getAction(skill, req.action) : undefined;
  if (!skill || !action) return { ok: false, error: "That agent doesn't have that skill" };
  const input = checkInputs(skill, req.input);
  if (!input.ok) return { ok: false, error: input.error };
  if (!(req.confidence >= 0 && req.confidence <= 1)) return { ok: false, error: "Confidence is between 0 and 1" };
  const dataClasses = [...new Set([...action.data, ...(req.dataClasses ?? [])])];
  const target = req.target ? { e164: req.target.e164 ?? null, email: req.target.email ?? null, country: req.target.country?.toUpperCase() ?? null } : null;
  const targetHashes = target ? [target.e164 ? hashSubject("phone", target.e164) : null, target.email ? hashSubject("email", target.email) : null].filter((h): h is string => !!h) : [];
  const taskId = await R.insertTask(q, { tenantId, agentId: a.id, runId, triggerKind: kind, skill: skill.key, skillVersion: skill.version, action: action.key, input: input.input,
    target, targetHashes, inbound: !!req.inbound, amountCents: req.amountCents ?? null, discountPct: req.discountPct ?? null, dataClasses, confidence: Math.round(req.confidence * 1000) / 1000 });
  await R.enqueue(q, { tenantId, agentId: a.id, operation: "execute", taskId });
  return { ok: true, data: { taskId } };
}

/** Adds a task for an agent, as the system (a channel's event). Refused when Run is off or the agent is retired. */
export async function submitTask(tenantId: string, req: TaskRequest): Promise<{ ok: true; data: { taskId: string } } | Fail> {
  return withSystem(tenantId, async (q) => {
    if (!(await runIsOn(q, tenantId))) return { ok: false, error: "Run isn't switched on for this business" };
    const a = await R.agent(q, tenantId, req.agentId);
    if (!a || a.status === "retired") return { ok: false, error: "That agent isn't working for this business" };
    return createTask(q, tenantId, a, req, "event", null);
  });
}

/** Starts a planning cycle for an agent (daily, or on an event). */
export async function startPlanning(tenantId: string, agentId: string, trigger: string): Promise<{ ok: true; data: { runId: string } } | Fail> {
  if (!/^[a-z][a-z0-9_]{1,39}$/.test(trigger)) return { ok: false, error: "A trigger is a short lowercase word" };
  return withSystem(tenantId, async (q) => {
    if (!(await runIsOn(q, tenantId))) return { ok: false, error: "Run isn't switched on for this business" };
    const a = await R.agent(q, tenantId, agentId);
    if (!a || a.status === "retired") return { ok: false, error: "That agent isn't working for this business" };
    const runId = await R.insertRun(q, tenantId, agentId, trigger);
    await R.enqueue(q, { tenantId, agentId, operation: "plan", runId });
    return { ok: true, data: { runId } };
  });
}

/** Businesses whose AI agents are switched off (platform/identity/parts.ts): nothing is planned or done for them meanwhile. */
const runOff = () => asPlatform(async (q) => [...(await tenantsWithoutPart(q, "run"))]);

/**
 * Starts today's planning cycle for every active agent that hasn't had one yet (UTC day), and the weekly cycle on
 * Mondays. Called by the scheduled job every few minutes, so each agent plans once a day without anyone asking.
 */
export async function startDuePlanning(max = 50): Promise<number> {
  const off = await runOff();
  const due = await asPlatform(async (q) => (await q.query<{ tenant_id: string; id: string; trigger: string }>(
    `select a.tenant_id, a.id, t.trigger from agents.hired a
       cross join lateral (select 'daily' trigger union all select 'weekly' where extract(isodow from now()) = 1) t
     where a.status = 'active' and ($1::uuid[] is null or a.tenant_id = any($1::uuid[])) and a.tenant_id <> all($3::uuid[])
       and not exists (select 1 from agents.runs r where r.tenant_id = a.tenant_id and r.agent_id = a.id and r.trigger = t.trigger
                       and r.created_at >= date_trunc('day', now()))
     order by a.created_at limit $2`, [jobTenants, max, off])).rows);
  let started = 0;
  for (const d of due) if ((await startPlanning(d.tenant_id, d.id, d.trigger)).ok) started++;
  return started;
}

/** What the planner sees: the agent's industry, result and skills, nothing about any customer. */
function planInput(a: R.Agent, trigger: string): PlanInput {
  return { trigger, industry: a.industry, result: a.result, skills: a.skills.map((s) => {
    const sk = getSkill(s.key, s.version);
    return { key: s.key, version: s.version, actions: sk?.actions.map((x) => x.key) ?? [], standing: sk?.standing?.action ?? null };
  }) };
}

async function plan(job: R.Job): Promise<void> {
  const ctx = await withSystem(job.tenantId, async (q) => {
    const a = await R.agent(q, job.tenantId, job.agentId);
    const run = await q.query<{ trigger: string }>("select trigger from agents.runs where tenant_id = $1 and id = $2", [job.tenantId, job.runId]);
    return a && run.rows[0] ? { a, trigger: run.rows[0].trigger } : null;
  });
  if (!ctx) return;
  const input = planInput(ctx.a, ctx.trigger);
  let planner = builtinPlanner;
  let specs: TaskSpec[];
  let fallback: string | null = null;
  try {
    planner = currentPlanner(process.env, process.env.ASSISTANT_LANGGRAPH_URL ? await assistantServiceToken("assistant_langgraph") : null);
    specs = await planner.plan(input);
  } catch (e) {
    fallback = clean(e);
    log("agent planner failed, using the built-in plan", { planner: planner.name, error: fallback });
    planner = builtinPlanner;
    specs = await builtinPlanner.plan(input);
  }
  await withSystem(job.tenantId, async (q) => {
    let planned = 0;
    const rejected: string[] = [];
    for (const s of specs.slice(0, 50)) {
      const r = await createTask(q, job.tenantId, ctx.a, { agentId: ctx.a.id, ...s }, "plan", job.runId);
      if (r.ok) planned++; else rejected.push(`${s.skill}.${s.action}: ${r.error}`.slice(0, 120));
    }
    await R.finishRun(q, job.tenantId, job.runId!, { planner: planner.name, state: { planned, rejected, fallback } });
  });
}

/** Facts the policy check needs that live outside this module: the opt-out list and consent records. */
async function consentFor(q: Queryable, tenantId: string, t: R.Task, action: SkillAction): Promise<{ optedOut: boolean; express: boolean }> {
  if (!t.target) return { optedOut: false, express: false };
  const optedOut = await isOptedOut(q, { email: t.target.email ?? null, phone: t.target.e164 ?? null });
  const hashes = [t.target.e164 ? hashSubject("phone", t.target.e164) : null, t.target.email ? hashSubject("email", t.target.email) : null].filter((h): h is string => !!h);
  const channel = action.channel === "sms" || action.channel === "phone" || action.channel === "whatsapp" || action.channel === "email" ? action.channel : null;
  const express = channel ? await R.hasConsent(q, tenantId, hashes, channel) : false;
  return { optedOut, express };
}

/** Where a tool's data goes. Unknown outside providers are treated as outside with no BAA (the strictest reading). */
async function destinationOf(q: Queryable, toolName: string): Promise<Destination> {
  const d = getTool(toolName)?.destination;
  if (!d || d.kind === "internal") return { kind: "internal" };
  const c = await R.compliance(q, d.key);
  return c ? { kind: c.kind, key: c.key, hosting: c.hosting, baa: c.baaSigned } : { ...d, baa: false, hosting: d.hosting };
}

async function runPolicy(q: Queryable, t: R.Task, a: R.Agent, action: SkillAction): Promise<PolicyResult> {
  return checkPolicy({
    action, at: now(), limits: a.limits, recipient: t.target, inbound: t.inbound,
    consent: await consentFor(q, t.tenantId, t, action), dataClasses: t.dataClasses, destination: await destinationOf(q, action.tool),
    masked: false, amountCents: t.amountCents, discountPct: t.discountPct,
  });
}

const actionKey = (t: R.Task) => `${t.skill}.${t.action}`;

/** Files a hand-off and the matching evidence and event, and moves the task to where it waits. */
async function handOff(q: Queryable, t: R.Task, o: { queue: "approvals" | "specialist"; reason: string; summary: string; tool?: string | null; policy?: PolicyResult | null }): Promise<void> {
  const h = await R.insertHandoff(q, { tenantId: t.tenantId, agentId: t.agentId, taskId: t.id, queue: o.queue, reason: o.reason, tool: o.tool ?? null, summary: o.summary });
  const status = h.existing ? "waiting_connection" : o.queue === "approvals" ? "awaiting_approval" : "handed_off";
  await R.updateTask(q, t.tenantId, t.id, { status });
  await R.appendEvidence(q, { tenantId: t.tenantId, agentId: t.agentId, taskId: t.id, handoffId: h.id, kind: "handed_off", action: actionKey(t), level: t.level, mode: t.mode,
    confidence: t.confidence, recommendation: { queue: o.queue, reason: o.reason, summary: o.summary }, policy: o.policy ?? null, tool: o.tool ?? null });
  if (!h.existing) await publish(q, { type: "approval.requested", tenantId: t.tenantId, payload: { module: "agents", handoffId: h.id, agentId: t.agentId, queue: o.queue, reason: o.reason } });
}

type Step = { kind: "done" } | { kind: "later"; at: Date } | { kind: "call"; tool: string; input: Record<string, unknown>; policy: PolicyResult; approver: string | null };

/** Decides one task inside its transaction. Returns whether to call the tool (outside the transaction), wait, or stop. */
async function decideTask(q: Queryable, job: R.Job): Promise<Step> {
  const t = await R.task(q, job.tenantId, job.taskId!, true);
  if (!t || !["planned", "running", "deferred", "awaiting_approval"].includes(t.status)) return { kind: "done" };
  if (t.status === "awaiting_approval" && !t.approvedAt) return { kind: "done" };
  const a = await R.agent(q, job.tenantId, t.agentId);
  const skill = getSkill(t.skill, t.skillVersion);
  const action = skill ? getAction(skill, t.action) : undefined;
  if (!a || !action) {
    await R.updateTask(q, t.tenantId, t.id, { status: "failed" });
    if (a) await R.appendEvidence(q, { tenantId: t.tenantId, agentId: a.id, taskId: t.id, kind: "failed", action: actionKey(t), result: { error: "The skill version is no longer available" } });
    return { kind: "done" };
  }
  const s = await R.settings(q, job.tenantId);
  if (s.paused || a.status === "paused") return { kind: "later", at: new Date(Date.now() + PAUSE_RECHECK_MS) };
  if (!(await runIsOn(q, job.tenantId))) {
    await R.updateTask(q, t.tenantId, t.id, { status: "failed" });
    await R.appendEvidence(q, { tenantId: t.tenantId, agentId: a.id, taskId: t.id, kind: "failed", action: actionKey(t), result: { error: "Run is switched off for this business" } });
    return { kind: "done" };
  }

  // Already approved by a person: straight to the call (the policy is checked again just before it).
  if (t.approvedAt) {
    const policy = await runPolicy(q, t, a, action);
    return afterPolicy(q, t, action, policy, t.approvedBy);
  }

  const row = await R.autonomy(q, t.tenantId, t.agentId, actionKey(t));
  const d = decide({ action, level: row?.level ?? 1, limits: a.limits, unattendedSends: s.unattendedSends, at: now(), amountCents: t.amountCents, discountPct: t.discountPct });
  await R.updateTask(q, t.tenantId, t.id, { level: d.level, mode: d.mode, status: "running" });
  const tl = { ...t, level: d.level, mode: d.mode };
  const label = action.label;

  if (d.mode === "observe") {
    await R.updateTask(q, t.tenantId, t.id, { status: "observed" });
    await R.appendEvidence(q, { tenantId: t.tenantId, agentId: a.id, taskId: t.id, kind: "observed", action: actionKey(t), level: d.level, mode: d.mode, confidence: t.confidence,
      recommendation: { label, reasons: d.reasons } });
    return { kind: "done" };
  }

  const policy = await runPolicy(q, t, a, action);
  await R.appendEvidence(q, { tenantId: t.tenantId, agentId: a.id, taskId: t.id, kind: "proposed", action: actionKey(t), level: d.level, mode: d.mode, confidence: t.confidence,
    recommendation: { label, reasons: d.reasons, skillVersion: t.skillVersion }, evidence: { trigger: t.triggerKind, runId: t.runId, dataClasses: t.dataClasses }, policy });

  if (policy.outcome === "block") {
    const why = policy.checks.filter((c) => !c.ok).map((c) => c.reason).join("; ");
    await R.appendEvidence(q, { tenantId: t.tenantId, agentId: a.id, taskId: t.id, kind: "blocked", action: actionKey(t), level: d.level, mode: d.mode, policy });
    await publish(q, { type: "agent.policy_blocked", tenantId: t.tenantId, payload: { agentId: a.id, taskId: t.id, checks: policy.checks.filter((c) => !c.ok).map((c) => c.name) } });
    await handOff(q, tl, { queue: "specialist", reason: "policy_block", summary: `${label}: stopped by policy (${why})`, policy });
    return { kind: "done" };
  }
  if (t.confidence < MIN_CONFIDENCE) {
    await handOff(q, tl, { queue: "specialist", reason: "low_confidence", summary: `${label}: the agent isn't sure (${Math.round(t.confidence * 100)}% confident)`, policy });
    return { kind: "done" };
  }
  if (action.risk === "high") {
    await handOff(q, tl, { queue: "approvals", reason: "high_risk", summary: `${label}: needs your decision`, policy });
    return { kind: "done" };
  }
  if (d.mode === "recommend" || d.mode === "draft") {
    const outside = d.reasons.some((r) => /hours|closed|channel|discount|money limit/.test(r));
    const reason = d.mode === "draft" ? "draft" : outside ? "outside_limits" : "recommend";
    await handOff(q, tl, { queue: "approvals", reason, summary: `${label}: ${d.mode === "draft" ? "drafted for your approval" : "recommended"}${d.reasons.length ? ` (${d.reasons[0]})` : ""}`, policy });
    return { kind: "done" };
  }
  return afterPolicy(q, tl, action, policy, null);
}

/** After a passing or deferring policy check on a task that may act: defer, ask for the missing connection, or call. */
async function afterPolicy(q: Queryable, t: R.Task, action: SkillAction, policy: PolicyResult, approver: string | null): Promise<Step> {
  if (policy.outcome === "block") {
    await R.appendEvidence(q, { tenantId: t.tenantId, agentId: t.agentId, taskId: t.id, kind: "blocked", action: actionKey(t), level: t.level, mode: t.mode, policy });
    await handOff(q, { ...t, approvedAt: null }, { queue: "specialist", reason: "policy_block", summary: `${action.label}: stopped by policy (${policy.checks.filter((c) => !c.ok).map((c) => c.reason).join("; ")})`, policy });
    return { kind: "done" };
  }
  if (policy.outcome === "defer") {
    await R.updateTask(q, t.tenantId, t.id, { status: "deferred" });
    await R.appendEvidence(q, { tenantId: t.tenantId, agentId: t.agentId, taskId: t.id, kind: "deferred", action: actionKey(t), level: t.level, mode: t.mode, policy,
      result: { retryAt: policy.retryAt?.toISOString() ?? null } });
    return { kind: "later", at: policy.retryAt ?? new Date(Date.now() + 3600_000) };
  }
  if (!getTool(action.tool)) {
    await handOff(q, t, { queue: "specialist", reason: "no_connection", tool: action.tool, summary: `${action.label}: the business's system for this isn't connected yet`, policy });
    return { kind: "done" };
  }
  await R.updateTask(q, t.tenantId, t.id, { status: "running" });
  return { kind: "call", tool: action.tool, input: t.input, policy, approver };
}

async function execute(job: R.Job): Promise<"done" | { later: Date }> {
  const step = await withSystem(job.tenantId, (q) => decideTask(q, job));
  if (step.kind === "done") return "done";
  if (step.kind === "later") return { later: step.at };
  const tool = getTool(step.tool)!;
  const out = await tool.run({ tenantId: job.tenantId, agentId: job.agentId, taskId: job.taskId! }, step.input);
  await withSystem(job.tenantId, async (q) => {
    const t = (await R.task(q, job.tenantId, job.taskId!, true))!;
    // The evidence log keeps a small result; a tool that answers with more is recorded as too long to keep.
    const result: Record<string, unknown> = JSON.stringify(out.result ?? {}).length <= 3800 ? (out.result ?? {}) : { tooLongToKeep: true };
    await R.updateTask(q, job.tenantId, t.id, { status: "done", result, undoToken: out.undoToken ?? null, actedAt: now() });
    await R.appendEvidence(q, { tenantId: job.tenantId, agentId: t.agentId, taskId: t.id, kind: "acted", action: actionKey(t), level: t.level, mode: t.mode, confidence: t.confidence,
      policy: step.policy, approverId: step.approver, tool: step.tool, toolInput: step.input, result });
    await publish(q, { type: "agent.task_finished", tenantId: job.tenantId, payload: { agentId: t.agentId, taskId: t.id, skill: t.skill, action: t.action, status: "done" } });
  });
  return "done";
}

/** A tool kept failing: the task goes to the specialist and the action steps down one level (an error). */
async function giveUp(job: R.Job, error: string): Promise<void> {
  await withSystem(job.tenantId, async (q) => {
    const t = await R.task(q, job.tenantId, job.taskId!, true);
    if (!t) return;
    await R.appendEvidence(q, { tenantId: t.tenantId, agentId: t.agentId, taskId: t.id, kind: "failed", action: actionKey(t), level: t.level, mode: t.mode, result: { error } });
    const skill = getSkill(t.skill, t.skillVersion);
    const action = skill ? getAction(skill, t.action) : undefined;
    await handOff(q, t, { queue: "specialist", reason: "tool_error", tool: action?.tool ?? null, summary: `${action?.label ?? t.action}: kept failing (${error.slice(0, 120)})` });
    await stepDown(q, t.tenantId, t.agentId, actionKey(t), "error", error, SYSTEM_USER_ID);
  });
}

/** Steps an action down one level after a complaint or an error, with evidence, audit and an event. */
export async function stepDown(q: Queryable, tenantId: string, agentId: string, action: string, kind: "complaint" | "error", note: string, by: string): Promise<{ from: number; to: number } | null> {
  const row = await R.autonomy(q, tenantId, agentId, action, true);
  if (!row) return null;
  const next = afterIncident({ level: row.level, cleanApprovals: row.cleanApprovals, suggestedLevel: row.suggestedLevel });
  await R.saveAutonomy(q, tenantId, agentId, action, { ...next, stepDownReason: `${kind}: ${note}`.slice(0, 300) }, by);
  await R.appendEvidence(q, { tenantId, agentId, kind: "incident", action, level: next.level, recommendation: { kind, note: note.slice(0, 300), from: row.level, to: next.level } });
  await audit(q, { action: "agent.stepped_down", tenantId, targetType: "agent", targetId: agentId, reason: note.slice(0, 300), metadata: { action, kind, from: row.level, to: next.level } });
  await publish(q, { type: "agent.stepped_down", tenantId, payload: { agentId, action, from: row.level, to: next.level, kind } });
  return { from: row.level, to: next.level };
}

/** Runs due agent jobs (called by the scheduled job). Engines and tools are only ever called from here. */
export async function runAgentJobs(max = 20): Promise<{ done: number; failed: number }> {
  let done = 0, failed = 0;
  const off = await runOff();
  for (let i = 0; i < max; i++) {
    const job = await asPlatform((q) => R.claim(q, jobTenants, off));
    if (!job) break;
    try {
      const r = job.operation === "plan" ? await plan(job).then(() => "done" as const) : await execute(job);
      await asPlatform((q) => (r === "done" ? R.jobDone(q, job.id) : R.jobLater(q, job.id, r.later)));
      done++;
    } catch (e) {
      failed++;
      const msg = clean(e);
      log("agent job failed", { jobId: job.id, operation: job.operation, attempt: job.attempts, error: msg });
      const final = await asPlatform((q) => R.jobFailed(q, job.id, msg, RETRY_MS));
      if (final && job.operation === "execute") await giveUp(job, msg).catch((err) => log("agent give-up failed", { jobId: job.id, error: clean(err) }));
      else if (final && job.runId) await withSystem(job.tenantId, (q) => R.finishRun(q, job.tenantId, job.runId!, { planner: "none", state: {}, error: msg })).catch(() => {});
    }
  }
  return { done, failed };
}
