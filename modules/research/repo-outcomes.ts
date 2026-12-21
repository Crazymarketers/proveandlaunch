/** SQL for desired-outcome goals and persona chats (research schema only). Every query names the tenant too. */
import type { Queryable } from "@/shared/db/client";
import type { Lever } from "./types";
import type { Target } from "./outcome-target";
import { isId } from "./repo";

/** Where a desired-outcome goal stands. */
export type GoalStatus = "active" | "reached" | "flattened" | "limit" | "stopped";
/** A stored desired-outcome goal. */
export type Goal = { id: string; tenantId: string; experimentId: string; createdBy: string; target: Target; maxRounds: number; status: GoalStatus;
  bestVariantId: string | null; createdAt: Date; finishedAt: Date | null };
/** Where a round is. */
export type RoundStatus = "proposed" | "running" | "complete" | "cancelled";
/** A stored round. */
export type Round = { id: string; goalId: string; round: number; status: RoundStatus; estimateCredits: number; proposedBy: string | null; approvedBy: string | null;
  approvedAt: Date | null; createdAt: Date };
/** A stored variant and its measured result. */
export type Variant = { id: string; goalId: string; roundId: string; lever: Lever | null; change: string | null; proposal: string | null; parentVariantId: string | null;
  included: boolean; experimentId: string | null; measured: number | null; progress: number | null; met: boolean | null; display: string | null };

const goal = (r: Record<string, never>): Goal => ({ id: r.id, tenantId: r.tenant_id, experimentId: r.experiment_id, createdBy: r.created_by, target: r.target,
  maxRounds: r.max_rounds, status: r.status, bestVariantId: r.best_variant_id, createdAt: r.created_at, finishedAt: r.finished_at });
const round = (r: Record<string, never>): Round => ({ id: r.id, goalId: r.goal_id, round: r.round, status: r.status, estimateCredits: r.estimate_credits,
  proposedBy: r.proposed_by, approvedBy: r.approved_by, approvedAt: r.approved_at, createdAt: r.created_at });
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const variant = (r: Record<string, never>): Variant => ({ id: r.id, goalId: r.goal_id, roundId: r.round_id, lever: r.lever, change: r.change, proposal: r.proposal,
  parentVariantId: r.parent_variant_id, included: r.included, experimentId: r.experiment_id, measured: num(r.measured), progress: num(r.progress), met: r.met, display: r.display });

/** Stores a new goal. */
export async function insertGoal(q: Queryable, t: string, g: { experimentId: string; createdBy: string; target: Target; maxRounds: number }): Promise<string> {
  return (await q.query<{ id: string }>(`insert into research.outcome_goals(tenant_id, experiment_id, created_by, target, max_rounds) values ($1,$2,$3,$4::jsonb,$5) returning id`,
    [t, g.experimentId, g.createdBy, JSON.stringify(g.target), g.maxRounds])).rows[0].id;
}
/** One goal, optionally locked. */
export async function getGoal(q: Queryable, t: string, id: string, lock = false): Promise<Goal | null> {
  if (!isId(id)) return null;
  const r = await q.query(`select * from research.outcome_goals where tenant_id = $1 and id = $2${lock ? " for update" : ""}`, [t, id]);
  return r.rows[0] ? goal(r.rows[0] as never) : null;
}
/** Goals for an experiment. */
export async function goalsFor(q: Queryable, t: string, experimentId: string): Promise<Goal[]> {
  if (!isId(experimentId)) return [];
  return (await q.query(`select * from research.outcome_goals where tenant_id = $1 and experiment_id = $2 order by created_at desc`, [t, experimentId])).rows.map((r) => goal(r as never));
}
/** Marks a goal finished with a status. */
export async function finishGoal(q: Queryable, t: string, id: string, status: Exclude<GoalStatus, "active">): Promise<void> {
  await q.query(`update research.outcome_goals set status = $3, finished_at = now(), updated_at = now() where tenant_id = $1 and id = $2`, [t, id, status]);
}
/** Records a goal's best variant so far. */
export async function setBest(q: Queryable, t: string, id: string, variantId: string): Promise<void> {
  await q.query(`update research.outcome_goals set best_variant_id = $3, updated_at = now() where tenant_id = $1 and id = $2`, [t, id, variantId]);
}

/** Stores a new round. */
export async function insertRound(q: Queryable, t: string, r: { goalId: string; round: number; status: RoundStatus; estimateCredits: number; proposedBy: string | null }): Promise<string> {
  return (await q.query<{ id: string }>(`insert into research.outcome_rounds(tenant_id, goal_id, round, status, estimate_credits, proposed_by, finished_at)
    values ($1,$2,$3,$4,$5,$6, case when $4 = 'complete' then now() end) returning id`, [t, r.goalId, r.round, r.status, r.estimateCredits, r.proposedBy])).rows[0].id;
}
/** A goal's rounds in order. */
export async function rounds(q: Queryable, t: string, goalId: string): Promise<Round[]> {
  return (await q.query(`select * from research.outcome_rounds where tenant_id = $1 and goal_id = $2 order by round`, [t, goalId])).rows.map((r) => round(r as never));
}
/** Updates a round's status, estimate or approver. */
export async function setRound(q: Queryable, t: string, id: string, f: { status: RoundStatus; estimateCredits?: number; approvedBy?: string }): Promise<void> {
  await q.query(`update research.outcome_rounds set status = $3, estimate_credits = coalesce($4, estimate_credits), approved_by = coalesce($5, approved_by),
    approved_at = case when $5::uuid is not null then now() else approved_at end, finished_at = case when $3 in ('complete','cancelled') then now() else finished_at end
    where tenant_id = $1 and id = $2`, [t, id, f.status, f.estimateCredits ?? null, f.approvedBy ?? null]);
}

/** Stores a new variant. */
export async function insertVariant(q: Queryable, t: string, v: { goalId: string; roundId: string; lever: Lever | null; change: string | null; proposal: string | null;
  parentVariantId: string | null; experimentId: string | null }): Promise<string> {
  return (await q.query<{ id: string }>(`insert into research.outcome_variants(tenant_id, goal_id, round_id, lever, change, proposal, parent_variant_id, experiment_id, created_at)
    values ($1,$2,$3,$4,$5,$6,$7,$8, clock_timestamp()) returning id`, [t, v.goalId, v.roundId, v.lever, v.change, v.proposal, v.parentVariantId, v.experimentId])).rows[0].id;
}
/** A goal's variants in order. */
export async function variants(q: Queryable, t: string, goalId: string): Promise<Variant[]> {
  return (await q.query(`select * from research.outcome_variants where tenant_id = $1 and goal_id = $2 order by created_at, id`, [t, goalId])).rows.map((r) => variant(r as never));
}
/** Updates a variant's inclusion, proposal or experiment. */
export async function updateVariant(q: Queryable, t: string, id: string, f: Partial<Pick<Variant, "included" | "proposal" | "experimentId">>): Promise<void> {
  await q.query(`update research.outcome_variants set included = coalesce($3, included), proposal = coalesce($4, proposal), experiment_id = coalesce($5, experiment_id)
    where tenant_id = $1 and id = $2`, [t, id, f.included ?? null, f.proposal ?? null, f.experimentId ?? null]);
}
/** Records a variant's measured result. */
export async function measureVariant(q: Queryable, t: string, id: string, m: { measured: number | null; progress: number | null; met: boolean | null; display: string | null }): Promise<void> {
  await q.query(`update research.outcome_variants set measured = $3, progress = $4, met = $5, display = $6 where tenant_id = $1 and id = $2`,
    [t, id, m.measured, m.progress, m.met, m.display]);
}

// ---------- Persona chat ----------

/** A stored persona chat. */
export type Chat = { id: string; experimentId: string; askedBy: string; personaIds: string[] | null; question: string; status: "pending" | "answered" | "failed";
  answers: { personaId: string; answer: string }[] | null; credits: number; createdAt: Date };
const chat = (r: Record<string, never>): Chat => ({ id: r.id, experimentId: r.experiment_id, askedBy: r.asked_by, personaIds: r.persona_ids, question: r.question,
  status: r.status, answers: r.answers, credits: r.credits, createdAt: r.created_at });

/** Stores a new question. */
export async function insertChat(q: Queryable, t: string, c: { experimentId: string; askedBy: string; personaIds: string[] | null; question: string; credits: number }): Promise<string> {
  return (await q.query<{ id: string }>(`insert into research.persona_chats(tenant_id, experiment_id, asked_by, persona_ids, question, credits, created_at) values ($1,$2,$3,$4,$5,$6, clock_timestamp()) returning id`,
    [t, c.experimentId, c.askedBy, c.personaIds, c.question, c.credits])).rows[0].id;
}
/** Questions asked about an experiment, oldest first. */
export async function chats(q: Queryable, t: string, experimentId: string): Promise<Chat[]> {
  if (!isId(experimentId)) return [];
  return (await q.query(`select * from research.persona_chats where tenant_id = $1 and experiment_id = $2 order by created_at, id`, [t, experimentId])).rows.map((r) => chat(r as never));
}
/** One question, optionally locked. */
export async function getChat(q: Queryable, t: string, id: string, lock = false): Promise<Chat | null> {
  if (!isId(id)) return null;
  const r = await q.query(`select * from research.persona_chats where tenant_id = $1 and id = $2${lock ? " for update" : ""}`, [t, id]);
  return r.rows[0] ? chat(r.rows[0] as never) : null;
}
/** Questions asked about an experiment since a time (for the daily limit). */
export async function chatsSince(q: Queryable, t: string, experimentId: string, since: Date): Promise<number> {
  return (await q.query<{ n: number }>(`select count(*)::int n from research.persona_chats where tenant_id = $1 and experiment_id = $2 and created_at >= $3`, [t, experimentId, since])).rows[0].n;
}
/** Records the answers (or a failure) for a pending question. */
export async function finishChat(q: Queryable, t: string, id: string, f: { status: "answered" | "failed"; answers?: Chat["answers"] }): Promise<void> {
  await q.query(`update research.persona_chats set status = $3, answers = $4::jsonb, answered_at = now() where tenant_id = $1 and id = $2 and status = 'pending'`,
    [t, id, f.status, f.answers ? JSON.stringify(f.answers) : null]);
}
/** Queues the job that asks the engine a question. */
export async function enqueueAsk(q: Queryable, t: string, experimentId: string, chatId: string): Promise<void> {
  await q.query(`insert into research.jobs(tenant_id, experiment_id, operation, chat_id, max_attempts) values ($1,$2,'ask',$3,3)`, [t, experimentId, chatId]);
}
