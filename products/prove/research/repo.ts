/**
 * SQL for the research schema only. Business-facing reads run inside withTenant (row-level security keeps each business
 * to its own rows, and keeps salespeople out); the job queue is claimed as the platform and each job then runs inside the
 * experiment's own business (withSystem). Every query also names the tenant, so a missed context can't widen it.
 */
import type { Queryable } from "@/shared/db/client";
import type { Audience, ExperimentInputs as Inputs, ModelType, ResearchResult, Status } from "./types";

/** One experiment as research stores it. */
export type Experiment = {
  parentId?: string | null;
  id: string; tenantId: string; createdBy: string; modelType: ModelType; brief: string; audience: Audience; inputs: Inputs;
  status: Status; percent: number; engineKey: string | null; engineRef: string | null; result: ResearchResult | null; error: string | null;
  queuedAt: Date | null; startedAt: Date | null; finishedAt: Date | null; createdAt: Date; updatedAt: Date;
  studyId: string | null; competitors: string[]; estimate: Estimate | null; creditsHeld: number; creditsCharged: number | null; prepareFee: number;
  /** Goes up each time it is prepared or run, so work left over from an earlier try can tell it is out of date. */
  attempt: number;
  /** What the current try's preparation was charged: exactly this comes back if it doesn't finish. */
  prepareFeeTry: number;
};
/** Stored with the experiment. The business only ever sees credits. */
/** approvalId: the marketing approval filed when this estimate went over the department's monthly budget. */
export type Estimate = { estimateId: string; tokens: number; llmCalls: number; credits: number; costCents: number; personas: number; rounds: number; approvalId?: string };
type Db = {
  id: string; tenant_id: string; created_by: string; model_type: ModelType; brief: string; audience: Audience; inputs: Inputs; status: Status; percent: number;
  engine_key: string | null; engine_ref: string | null; result: ResearchResult | null; error: string | null; queued_at: Date | null; started_at: Date | null;
  finished_at: Date | null; created_at: Date; updated_at: Date;
  study_id: string | null; competitors: string[] | null; estimate: Estimate | null; credits_held: number | null; credits_charged: number | null; prepare_fee: number | null;
  attempt?: number; prepare_fee_try?: number;
};
const toRow = (r: Db): Experiment => ({
  parentId: (r as Db & { parent_id?: string | null }).parent_id ?? null,
  id: r.id, tenantId: r.tenant_id, createdBy: r.created_by, modelType: r.model_type, brief: r.brief, audience: r.audience, inputs: r.inputs, status: r.status,
  percent: r.percent, engineKey: r.engine_key, engineRef: r.engine_ref, result: r.result, error: r.error, queuedAt: r.queued_at, startedAt: r.started_at,
  finishedAt: r.finished_at, createdAt: r.created_at, updatedAt: r.updated_at,
  studyId: r.study_id ?? null, competitors: r.competitors ?? [], estimate: r.estimate ?? null, creditsHeld: r.credits_held ?? 0, creditsCharged: r.credits_charged ?? null,
  prepareFee: r.prepare_fee ?? 0, attempt: r.attempt ?? 0, prepareFeeTry: r.prepare_fee_try ?? 0,
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Whether a string is a UUID. */
export const isId = (id: string) => UUID.test(id);
const ACTIVE_SQL = "('queued','building_personas','individual_evaluation','group_discussion','adversarial_review','interviews','synthesising')";

/** Stores a new experiment. */
export async function insert(q: Queryable, tenantId: string, e: { createdBy: string; modelType: ModelType; brief: string; audience: Audience; inputs: Inputs; studyId?: string | null; competitors?: string[]; parentId?: string | null }): Promise<string> {
  return (await q.query<{ id: string }>(`insert into research.experiments(tenant_id, created_by, model_type, brief, audience, inputs, study_id, competitors, parent_id)
    values ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8::jsonb,$9) returning id`, [tenantId, e.createdBy, e.modelType, e.brief, JSON.stringify(e.audience), JSON.stringify(e.inputs),
    e.studyId ?? null, JSON.stringify(e.competitors ?? []), e.parentId ?? null])).rows[0].id;
}

/** One experiment, optionally locked. */
export async function get(q: Queryable, tenantId: string, id: string, lock = false): Promise<Experiment | null> {
  if (!isId(id)) return null;
  const r = await q.query<Db>(`select * from research.experiments where tenant_id = $1 and id = $2${lock ? " for update" : ""}`, [tenantId, id]);
  return r.rows[0] ? toRow(r.rows[0]) : null;
}

/** The business's experiments, newest first (brief cut to a preview, no results). */
export async function list(q: Queryable, tenantId: string, limit = 50): Promise<Experiment[]> {
  // The list never carries engine details or results; the brief is cut to a preview.
  return (await q.query<Db>(`select id, tenant_id, created_by, model_type, left(brief, 160) as brief, audience, inputs, status, percent, null as engine_key,
    null as engine_ref, null as result, error, queued_at, started_at, finished_at, created_at, updated_at, study_id, competitors, null as estimate,
    credits_held, credits_charged, prepare_fee
    from research.experiments where tenant_id = $1 order by created_at desc, id limit $2`, [tenantId, limit])).rows.map(toRow);
}

/**
 * The library: search the brief (plain text, matched case-insensitively; % and _ are taken literally), filter by model
 * and status. Like list(), no engine details or results.
 */
export async function search(q: Queryable, tenantId: string, f: { text?: string; modelType?: ModelType; status?: Status; running?: boolean; ids?: string[] }, limit = 200, offset = 0): Promise<(Experiment & { verdict: string | null })[]> {
  const like = f.text ? "%" + f.text.replace(/[\\%_]/g, (c) => "\\" + c) + "%" : null;
  return (await q.query<Db & { verdict: string | null }>(`select id, tenant_id, created_by, model_type, left(brief, 160) as brief, audience, inputs, status, percent, null as engine_key,
    null as engine_ref, null as result, error, queued_at, started_at, finished_at, created_at, updated_at, study_id, competitors, null as estimate,
    credits_held, credits_charged, prepare_fee,
    case when status = 'complete' then result->>'verdict' end as verdict
    from research.experiments where tenant_id = $1 and ($2::text is null or brief ilike $2 escape '\\')
      and ($3::text is null or model_type = $3) and ($4::text is null or status = $4)
      and (not $5::boolean or status in ${ACTIVE_SQL})
      and ($8::uuid[] is null or id = any($8))
    order by created_at desc, id limit $6 offset $7`, [tenantId, like, f.modelType ?? null, f.status ?? null, f.running ?? false, limit, offset, f.ids ?? null])).rows.map((r) => ({ ...toRow(r), verdict: r.verdict }));
}

/**
 * Whether this experiment got as far as a run on an approved focus group. A stopped or failed one that did can be run
 * again as it is; one that didn't has to build its focus group again. One rule, so the page and its steps agree.
 */
export function gotToRun(e: Pick<Experiment, "queuedAt" | "startedAt">, group: { status: string } | null): boolean {
  return !!e.startedAt || (!!e.queuedAt && group?.status === "approved");
}

/** Which of these experiments finished with a result. */
export async function completeOf(q: Queryable, tenantId: string, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  return (await q.query<{ id: string }>("select id from research.experiments where tenant_id = $1 and id = any($2::uuid[]) and status = 'complete'", [tenantId, ids])).rows.map((r) => r.id);
}

/** How many experiments a business has, by model: all that were run, those run since `since`, and those running now. Drafts that never ran don't count. Counted in SQL, so it is right however many there are. */
export async function countsByModel(q: Queryable, tenantId: string, since: Date): Promise<{ modelType: ModelType; all: number; recent: number; running: number }[]> {
  return (await q.query<{ model_type: ModelType; n: number; recent: number; running: number }>(`select model_type, count(queued_at)::int n, count(*) filter (where queued_at >= $2)::int recent,
    count(*) filter (where status in ${ACTIVE_SQL})::int running from research.experiments where tenant_id = $1 group by model_type`, [tenantId, since])).rows
    .map((r) => ({ modelType: r.model_type, all: r.n, recent: r.recent, running: r.running }));
}

/** Every experiment of a business (or all businesses, for the platform) in a period: for counts and the console. */
export async function countSince(q: Queryable, tenantId: string, since: Date | null): Promise<number> {
  return (await q.query<{ n: number }>("select count(*)::int n from research.experiments where tenant_id = $1 and ($2::timestamptz is null or created_at >= $2)", [tenantId, since])).rows[0].n;
}

/** Experiments currently running. */
export async function countActive(q: Queryable, tenantId: string): Promise<number> {
  return (await q.query<{ n: number }>(`select count(*)::int n from research.experiments where tenant_id = $1 and status in ${ACTIVE_SQL}`, [tenantId])).rows[0].n;
}

/** Back to the start of a run: queued, nothing from any earlier run kept, and a new try so older jobs leave it alone. */
export async function markQueued(q: Queryable, tenantId: string, id: string): Promise<void> {
  await q.query(`update research.experiments set status = 'queued', percent = 0, engine_key = null, engine_ref = null, result = null, error = null,
    queued_at = now(), started_at = null, finished_at = null, attempt = attempt + 1, updated_at = now() where tenant_id = $1 and id = $2`, [tenantId, id]);
}

/** The engine has its own id for this run. Saved before the run starts, so a retry never sets it up twice. False if the run was stopped, or stopped and run again, meanwhile. */
export async function saveEngineRef(q: Queryable, tenantId: string, id: string, attempt: number, engineKey: string, engineRef: string): Promise<boolean> {
  const r = await q.query(`update research.experiments set engine_key = $3, engine_ref = $4, updated_at = now()
    where tenant_id = $1 and id = $2 and status = 'queued' and attempt = $5`, [tenantId, id, engineKey, engineRef, attempt]);
  return (r.rowCount ?? 0) === 1;
}

/** Marks a queued experiment started. False if it wasn't queued, or is queued for a later try. */
export async function markStarted(q: Queryable, tenantId: string, id: string, attempt: number, status: Status, percent: number): Promise<boolean> {
  const r = await q.query(`update research.experiments set status = $3, percent = $4, started_at = now(), updated_at = now()
    where tenant_id = $1 and id = $2 and status = 'queued' and attempt = $5`, [tenantId, id, status, percent, attempt]);
  return (r.rowCount ?? 0) === 1;
}

/** Records progress on a running experiment. */
export async function progress(q: Queryable, tenantId: string, id: string, status: Status, percent: number): Promise<void> {
  await q.query("update research.experiments set status = $3, percent = $4, updated_at = now() where tenant_id = $1 and id = $2", [tenantId, id, status, percent]);
}

/** Records how an experiment ended, with its result or error. */
export async function finish(q: Queryable, tenantId: string, id: string, f: { status: "complete" | "failed" | "cancelled"; result?: ResearchResult; error?: string }): Promise<void> {
  await q.query(`update research.experiments set status = $3, percent = case when $3 = 'complete' then 100 else percent end, result = $4::jsonb, error = $5,
    finished_at = now(), updated_at = now() where tenant_id = $1 and id = $2`, [tenantId, id, f.status, f.result ? JSON.stringify(f.result) : null, f.error ?? null]);
}

// ---------- Jobs ----------

/** A research job operation. */
export type Operation = "prepare" | "start" | "poll" | "cancel" | "ask";
/** One run on one engine, by the engine's own id. */
export type EngineRun = { engineKey: string; engineRef: string };
/** A queued research job. `attempt` is the experiment's try it was made for (null on jobs older than migration 0128); `engine` is the run a stop job must stop. */
export type Job = { id: number; tenantId: string; experimentId: string; operation: Operation; attempts: number; maxAttempts: number; chatId: string | null; attempt: number | null; engine: EngineRun | null };

/**
 * Queues a research job for the experiment's current try. A stop job names the engine run to stop: by the time it is
 * taken the experiment may be running again, with that run's id already cleared or replaced.
 */
export async function enqueue(q: Queryable, tenantId: string, j: { experimentId: string; operation: Operation; afterMs?: number; maxAttempts: number; engine?: EngineRun }): Promise<void> {
  await q.query(`insert into research.jobs(tenant_id, experiment_id, operation, run_after, max_attempts, engine_key, engine_ref, run_attempt)
    values ($1,$2,$3, now() + make_interval(secs => $4::double precision / 1000), $5, $6, $7, (select attempt from research.experiments where tenant_id = $1 and id = $2))`,
    [tenantId, j.experimentId, j.operation, j.afterMs ?? 0, j.maxAttempts, j.engine?.engineKey ?? null, j.engine?.engineRef ?? null]);
}

/**
 * A job still "running" after this long was cut off (a Worker stopped mid-way, say after the response it ran behind
 * ended): it is taken again, and that counts as a try.
 */
export const STALE_RUNNING = "5 minutes";
type JobRow = { id: string; tenant_id: string; experiment_id: string; operation: Operation; attempts: number; max_attempts: number; chat_id: string | null;
  run_attempt: number | null; engine_key: string | null; engine_ref: string | null };
const JOB_COLUMNS = "id, tenant_id, experiment_id, operation, attempts, max_attempts, chat_id, run_attempt, engine_key, engine_ref";
const toJob = (j: JobRow | undefined): Job | null =>
  j ? { id: Number(j.id), tenantId: j.tenant_id, experimentId: j.experiment_id, operation: j.operation, attempts: j.attempts, maxAttempts: j.max_attempts, chatId: j.chat_id,
    attempt: j.run_attempt, engine: j.engine_key && j.engine_ref ? { engineKey: j.engine_key, engineRef: j.engine_ref } : null } : null;

/** Platform only. Takes the next due job (or one left running too long); skip locked, so two schedulers never run the same one. */
export async function claim(q: Queryable, onlyTenants: string[] | null = null): Promise<Job | null> {
  const r = await q.query<JobRow>(
    `update research.jobs set status = 'running', attempts = attempts + 1, started_at = now() where id = (
       select id from research.jobs
       where ((status = 'queued' and run_after <= now()) or (status = 'running' and started_at < now() - interval '${STALE_RUNNING}'))
         and ($1::uuid[] is null or tenant_id = any($1::uuid[]))
       order by run_after, id limit 1 for update skip locked)
     returning ${JOB_COLUMNS}`, [onlyTenants]);
  return toJob(r.rows[0]);
}

/**
 * Platform only. Takes one experiment's waiting job of one kind, if it is still waiting (nobody else has it). Used to
 * start a preparation straight after the press rather than at the scheduled worker's next turn.
 */
export async function claimFor(q: Queryable, tenantId: string, experimentId: string, operation: Operation): Promise<Job | null> {
  const r = await q.query<JobRow>(
    `update research.jobs set status = 'running', attempts = attempts + 1, started_at = now() where id = (
       select id from research.jobs where tenant_id = $1 and experiment_id = $2 and operation = $3 and status = 'queued'
       order by id limit 1 for update skip locked)
     returning ${JOB_COLUMNS}`, [tenantId, experimentId, operation]);
  return toJob(r.rows[0]);
}

/** Marks a job done. */
export async function jobDone(q: Queryable, id: number): Promise<void> {
  await q.query("update research.jobs set status = 'done', finished_at = now(), last_error = null where id = $1", [id]);
}

/** Put back in the queue for its next turn (a poll that isn't finished). Its tries start again: this isn't a failure. */
export async function jobAgain(q: Queryable, id: number, afterMs: number): Promise<void> {
  await q.query(`update research.jobs set status = 'queued', attempts = 0, last_error = null, started_at = null,
    run_after = now() + make_interval(secs => $2::double precision / 1000) where id = $1`, [id, afterMs]);
}

/** Experiments created since a time. */
export async function createdSince(q: Queryable, tenantId: string, since: Date): Promise<number> {
  return (await q.query<{ n: number }>("select count(*)::int n from research.experiments where tenant_id = $1 and created_at >= $2", [tenantId, since])).rows[0].n;
}

/** Tried again later (backing off), or failed for good once its attempts are used up. Returns true when it is final. */
export async function jobFailed(q: Queryable, id: number, error: string, retryMs: number): Promise<boolean> {
  const r = await q.query<{ status: string }>(`update research.jobs set status = case when attempts >= max_attempts then 'failed' else 'queued' end,
    run_after = now() + make_interval(secs => least(3600, ($3::double precision / 1000) * power(2, attempts - 1))), last_error = $2,
    finished_at = case when attempts >= max_attempts then now() else null end where id = $1 returning status`, [id, error, retryMs]);
  return r.rows[0]?.status === "failed";
}

/** Platform only: how many runs are waiting, for the console's queue view. */
export async function waiting(q: Queryable): Promise<number> {
  return (await q.query<{ n: number }>("select count(*)::int n from research.jobs where status = 'queued'")).rows[0].n;
}

/** What the super admin console may see of one run: operational columns only, never the brief, inputs or results. */
export type ConsoleRun = Pick<Experiment, "id" | "tenantId" | "modelType" | "engineKey" | "status" | "percent" | "startedAt" | "finishedAt" | "estimate" | "creditsHeld" | "creditsCharged" | "prepareFee">
  & { runMetadata: ResearchResult["runMetadata"] | null };

/**
 * Platform only: one run for the super admin console, through research.console_runs() (migration 0053). Staff can't read
 * research.experiments itself unless that business has an open support session.
 */
export async function consoleRun(q: Queryable, id: string): Promise<ConsoleRun | null> {
  if (!isId(id)) return null;
  const r = (await q.query<{ id: string; tenant_id: string; model_type: ModelType; engine_key: string | null; status: Status; percent: number; started_at: Date | null;
    finished_at: Date | null; estimate: Estimate | null; credits_held: number | null; credits_charged: number | null; prepare_fee: number | null; run_metadata: ResearchResult["runMetadata"] | null }>(
    "select * from research.console_runs(array[$1::uuid])", [id])).rows[0];
  return r ? { id: r.id, tenantId: r.tenant_id, modelType: r.model_type, engineKey: r.engine_key, status: r.status, percent: r.percent, startedAt: r.started_at,
    finishedAt: r.finished_at, estimate: r.estimate, creditsHeld: r.credits_held ?? 0, creditsCharged: r.credits_charged, prepareFee: r.prepare_fee ?? 0, runMetadata: r.run_metadata } : null;
}
