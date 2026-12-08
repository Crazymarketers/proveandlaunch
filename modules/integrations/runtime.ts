import "server-only";
import type { Queryable } from "@/shared/db/client";
import { SYSTEM_USER_ID, withPlatform } from "@/shared/db/tenant";
import { publish } from "@/shared/events/outbox";
import { openSystemIncident } from "@/modules/admin/alerts";

/**
 * How every live provider call runs (Rulebook 4): as a job with a deadline per attempt, retries with backoff,
 * a rate limit below the provider's cap and a circuit breaker. Job rows, breaker state and the call log are
 * written in their own platform transactions, so a failure is recorded even when the caller's work rolls back.
 */

export type FailureKind = "auth" | "rate_limited" | "timeout" | "server" | "bad_request" | "network" | "circuit_open";
export class ProviderError extends Error {
  constructor(public kind: FailureKind, message: string, public retryAfterMs?: number) { super(message); }
}
const RETRYABLE: FailureKind[] = ["rate_limited", "timeout", "server", "network"];

export type Limits = { perMinute: number; timeoutMs: number; maxAttempts: number; breakerAfter: number; coolDownMs: number; budgetMs: number };
/** Apollo's caps are 200/min for search and 1,000/min for enrichment; we stay well below the lower one. */
export const LIMITS: Record<string, Limits> = {
  Apollo: { perMinute: 150, timeoutMs: 8000, maxAttempts: 3, breakerAfter: 5, coolDownMs: 60_000, budgetMs: 15_000 },
};
const DEFAULT_LIMITS: Limits = { perMinute: 60, timeoutMs: 8000, maxAttempts: 3, breakerAfter: 5, coolDownMs: 60_000, budgetMs: 15_000 };
export const limitsFor = (key: string) => LIMITS[key] ?? DEFAULT_LIMITS;

/** Integration bookkeeping is platform work: nobody signed in, never a business. */
export const asPlatform = <T>(fn: (q: Queryable) => Promise<T>) => withPlatform({ userId: SYSTEM_USER_ID }, fn);

let sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let now = () => Date.now();
/** Tests replace the clock and the wait so retries and cool-downs run instantly. */
export function setRuntimeClock(c?: { sleep?: (ms: number) => Promise<void>; now?: () => number }) {
  sleep = c?.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  now = c?.now ?? (() => Date.now());
}

/** Never log secrets or personal data: keep the provider's error code and message only, trimmed. */
const clean = (s: string) => s.replace(/[A-Za-z0-9_-]{24,}/g, "[redacted]").replace(/[^\s@]+@[^\s@]+/g, "[email]").slice(0, 300);

export type CallCtx = { tenantId: string | null; userId: string | null };
export type Bill = { credits: number; costCents: number };

async function providerId(q: Queryable, key: string): Promise<string> {
  const id = (await q.query<{ id: string }>("select id from integrations.providers where key = $1", [key])).rows[0]?.id;
  if (!id) throw new ProviderError("bad_request", `Unknown provider ${key}`);
  await q.query("insert into integrations.provider_state(provider_id) values ($1) on conflict do nothing", [id]);
  return id;
}

async function logCall(q: Queryable, p: { providerId: string; ctx: CallCtx; jobId: number; attempt: number; operation: string; result: string; ms: number; error?: string; bill?: Bill }) {
  await q.query(`insert into integrations.provider_calls(tenant_id, user_id, provider_id, operation, credits, cost_cents, result, job_id, attempt, duration_ms, error)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [p.ctx.tenantId, p.ctx.userId, p.providerId, p.operation, p.bill?.credits ?? 0, p.bill?.costCents ?? 0, p.result, p.jobId, p.attempt,
    Math.round(p.ms), p.error ? clean(p.error) : null]);
}

/** Opens the job, or refuses at once when the breaker is open or the provider is paused. */
async function admit(key: string, ctx: CallCtx, operation: string, payload: unknown, lim: Limits) {
  return asPlatform(async (q) => {
    const id = await providerId(q, key);
    const s = (await q.query<{ breaker: string; opened_at: Date | null; window_start: Date; window_count: number; throttled_until: Date | null; paused: boolean }>(
      `select s.breaker, s.opened_at, s.window_start, s.window_count, s.throttled_until, p.paused from integrations.provider_state s
       join integrations.providers p on p.id = s.provider_id where s.provider_id = $1 for update of s`, [id])).rows[0];
    const job = Number((await q.query<{ id: string }>(`insert into integrations.jobs(tenant_id, user_id, provider_key, operation, payload, status, max_attempts, started_at)
      values ($1,$2,$3,$4,$5,'running',$6, now()) returning id`, [ctx.tenantId, ctx.userId, key, operation, JSON.stringify(payload ?? {}), lim.maxAttempts])).rows[0].id);
    const refuse = async (result: string, why: string, kind: FailureKind) => {
      await logCall(q, { providerId: id, ctx, jobId: job, attempt: 0, operation, result, ms: 0, error: why });
      await q.query("update integrations.jobs set status = 'failed', last_error = $2, finished_at = now() where id = $1", [job, why]);
      return { refused: new ProviderError(kind, why) } as const;
    };
    if (s.paused) return refuse("circuit_open", "Paused in the console", "circuit_open");
    if (s.breaker === "open") {
      if (s.opened_at && now() - +s.opened_at < lim.coolDownMs) return refuse("circuit_open", "Circuit open after repeated failures", "circuit_open");
      await q.query("update integrations.provider_state set breaker = 'half_open', updated_at = now() where provider_id = $1", [id]); // one trial call
    }
    if (s.throttled_until && +s.throttled_until > now()) return refuse("rate_limited", "Provider asked us to wait", "rate_limited");
    // Fixed one-minute window, kept below the provider's cap.
    const fresh = now() - +s.window_start >= 60_000;
    const count = fresh ? 1 : s.window_count + 1;
    if (count > lim.perMinute) return refuse("rate_limited", `Over our limit of ${lim.perMinute} calls a minute`, "rate_limited");
    await q.query("update integrations.provider_state set window_start = case when $2 then now() else window_start end, window_count = $3, updated_at = now() where provider_id = $1",
      [id, fresh, count]);
    return { id, job } as const;
  });
}

/** Records the outcome on the job, the breaker and the provider's status, and alerts the console when it goes down. */
async function settle(key: string, providerId_: string, job: number, attempts: number, err: ProviderError | null, lim: Limits) {
  await asPlatform(async (q) => {
    if (!err) {
      await q.query("update integrations.jobs set status = 'done', attempts = $2, finished_at = now(), last_error = null where id = $1", [job, attempts]);
      const was = (await q.query<{ status: string }>("select status from integrations.providers where id = $1", [providerId_])).rows[0]?.status;
      await q.query("update integrations.provider_state set breaker = 'closed', failures = 0, opened_at = null, updated_at = now() where provider_id = $1", [providerId_]);
      await q.query("update integrations.providers set status = 'connected', last_error = null where id = $1", [providerId_]);
      if (was && was !== "connected") await publish(q, { type: "integration.status_changed", tenantId: null, payload: { providerKey: key, from: was, to: "connected" } });
      return;
    }
    await q.query("update integrations.jobs set status = 'failed', attempts = $2, finished_at = now(), last_error = $3 where id = $1", [job, attempts, clean(err.message)]);
    const st = (await q.query<{ failures: number; breaker: string }>(
      "update integrations.provider_state set failures = failures + 1, updated_at = now() where provider_id = $1 returning failures, breaker", [providerId_])).rows[0];
    if (err.kind === "rate_limited" && err.retryAfterMs)
      await q.query("update integrations.provider_state set throttled_until = now() + make_interval(secs => $2) where provider_id = $1", [providerId_, Math.ceil(err.retryAfterMs / 1000)]);
    const open = err.kind === "auth" || st.breaker === "half_open" || st.failures >= lim.breakerAfter;
    if (!open) return;
    const status = err.kind === "auth" ? "disconnected" : "down";
    const was = (await q.query<{ status: string }>("select status from integrations.providers where id = $1", [providerId_])).rows[0]?.status;
    await q.query("update integrations.provider_state set breaker = 'open', opened_at = now() where provider_id = $1", [providerId_]);
    await q.query("update integrations.providers set status = $2, last_error = $3 where id = $1", [providerId_, status, clean(err.message)]);
    if (was !== status) {
      await publish(q, { type: "integration.status_changed", tenantId: null, payload: { providerKey: key, from: was ?? "connected", to: status } });
      // The super admin sees this on the console overview and status page.
      await openSystemIncident(q, { title: `${key} ${status === "disconnected" ? "rejected our key" : "is failing"}`, affected: ["Prospect data"],
        summary: `Calls are paused for ${Math.round(lim.coolDownMs / 1000)} s, then retried. Businesses get stored data where there is some. Last error: ${clean(err.message)}` });
    }
  });
}

/**
 * Runs one provider call as a job: admitted past the breaker and the rate limit, tried up to maxAttempts times with
 * a timeout each, backing off between tries (or waiting as long as the provider asks, within the budget).
 */
export async function runProviderJob<T>(key: string, ctx: CallCtx, operation: string, payload: unknown,
  exec: (signal: AbortSignal) => Promise<T>, bill: (r: T) => Bill = () => ({ credits: 0, costCents: 0 })): Promise<T> {
  const lim = limitsFor(key);
  const a = await admit(key, ctx, operation, payload, lim);
  if ("refused" in a) throw a.refused;
  const started = now();
  let last: ProviderError | null = null;
  for (let attempt = 1; attempt <= lim.maxAttempts; attempt++) {
    const t0 = now();
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const value = await Promise.race([
        exec(ac.signal),
        new Promise<never>((_, rej) => { timer = setTimeout(() => { ac.abort(); rej(new ProviderError("timeout", `No answer within ${lim.timeoutMs / 1000} s`)); }, lim.timeoutMs); }),
      ]);
      const b = bill(value);
      await asPlatform((q) => logCall(q, { providerId: a.id, ctx, jobId: a.job, attempt, operation, result: "ok", ms: now() - t0, bill: b }));
      await settle(key, a.id, a.job, attempt, null, lim);
      return value;
    } catch (e) {
      last = e instanceof ProviderError ? e : new ProviderError("network", e instanceof Error ? e.message : "Network error");
      const result = last.kind === "timeout" ? "timeout" : last.kind === "rate_limited" ? "rate_limited" : last.kind === "auth" ? "auth_failed" : "error";
      await asPlatform((q) => logCall(q, { providerId: a.id, ctx, jobId: a.job, attempt, operation, result, ms: now() - t0, error: last!.message }));
      if (!RETRYABLE.includes(last.kind) || attempt === lim.maxAttempts) break;
      const wait = last.retryAfterMs ?? Math.min(4000, 250 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 100);
      if (now() - started + wait > lim.budgetMs) break;
      await sleep(wait);
    } finally {
      clearTimeout(timer);
    }
  }
  await settle(key, a.id, a.job, lim.maxAttempts, last, lim);
  throw last!;
}

// ---------- Background jobs (provider sync, retention) ----------

export async function enqueue(q: Queryable, j: { providerKey: string; operation: string; payload?: unknown; runAfter?: Date; maxAttempts?: number }) {
  // "Now" comes from the database clock, the same one drain() compares against. The app's clock can run ahead of it
  // (Docker, Workers vs Supabase), which would leave a job queued for now not yet due.
  await q.query("insert into integrations.jobs(provider_key, operation, payload, run_after, max_attempts) values ($1,$2,$3,coalesce($4::timestamptz, now()),$5)",
    [j.providerKey, j.operation, JSON.stringify(j.payload ?? {}), j.runAfter ?? null, j.maxAttempts ?? 3]);
}

export type Handler = (job: { id: number; providerKey: string; payload: Record<string, unknown> }) => Promise<void>;

/** Takes due jobs one at a time (skip locked, so two schedulers never run the same job) and retries failures later. */
export async function drain(handlers: Record<string, Handler>, max = 20): Promise<{ done: number; failed: number }> {
  let done = 0, failed = 0;
  for (let i = 0; i < max; i++) {
    const job = await asPlatform(async (q) => (await q.query<{ id: string; provider_key: string; operation: string; payload: Record<string, unknown> }>(
      `update integrations.jobs set status = 'running', attempts = attempts + 1, started_at = now() where id = (
         select id from integrations.jobs where status = 'queued' and run_after <= now() order by run_after limit 1 for update skip locked) returning id, provider_key, operation, payload`)).rows[0]);
    if (!job) break;
    const h = handlers[job.operation];
    try {
      if (!h) throw new Error(`No handler for ${job.operation}`);
      await h({ id: Number(job.id), providerKey: job.provider_key, payload: job.payload });
      await asPlatform((q) => q.query("update integrations.jobs set status = 'done', finished_at = now(), last_error = null where id = $1", [job.id]));
      done++;
    } catch (e) {
      failed++;
      const msg = clean(e instanceof Error ? e.message : String(e));
      await asPlatform((q) => q.query(`update integrations.jobs set status = case when attempts >= max_attempts then 'failed' else 'queued' end,
        run_after = now() + make_interval(secs => least(3600, 30 * power(2, attempts))::int), last_error = $2,
        finished_at = case when attempts >= max_attempts then now() else null end where id = $1`, [job.id, msg]));
    }
  }
  return { done, failed };
}
