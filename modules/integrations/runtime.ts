/**
 * The job runtime every outside call goes through: per-provider rate limits, a deadline per try, retries with
 * backoff, a circuit breaker and a call log. Keeping it in one place means one provider failing slows or stops only
 * that provider's work, and the fix for any provider-wide problem is made once.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { SYSTEM_USER_ID, withPlatform } from "@/shared/db/tenant";
import { publish } from "@/shared/events/outbox";
import { openSystemIncident } from "@/modules/admin/alerts";
import { DEFAULT_LIMITS, getAdapter } from "./catalog";
import { ProviderError, type FailureKind } from "./errors";
import type { Limits, Port } from "./ports";

export { ProviderError, type FailureKind } from "./errors";
/** Per-provider limits (requests per window, cool-down), re-exported for callers of the runtime. */
export type { Limits } from "./ports";

/**
 * How every live provider call runs (Rulebook 4): as a job with a deadline per attempt, retries with backoff,
 * a rate limit below the provider's cap and a circuit breaker. Job rows, breaker state and the call log are
 * written in their own platform transactions, so a failure is recorded even when the caller's work rolls back.
 */

const RETRYABLE: FailureKind[] = ["rate_limited", "timeout", "server", "network"];
/** The fixed reason on a call refused because one business or person used up their share of the minute. */
export const SHARE_REFUSAL = "Over this business's share of calls a minute";

/** Each provider's limits live on its adapter in the registry (catalog.ts). LIMITS is a live view of them by key. */
export const limitsFor = (key: string): Limits => getAdapter(key)?.limits ?? DEFAULT_LIMITS;
/** Every provider's limits by key, read live from the adapter registry, so a limit is defined once on its adapter. */
export const LIMITS: Record<string, Limits> = new Proxy({} as Record<string, Limits>, { get: (_, k) => (typeof k === "string" ? getAdapter(k)?.limits : undefined) });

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

/** Who a provider call is for: the business and person (or null for platform work), for the ledger and rate limits. */
export type CallCtx = { tenantId: string | null; userId: string | null };
/** What a call cost: credits charged to the business and our cost in cents, so the ledger shows margin per call. */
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
    // Each business's and person's share, checked before the shared window so a refused call doesn't use it up. Race-free:
    // the provider_state row lock above serialises admissions for this provider. Earlier share refusals don't count.
    const share = async (col: "tenant_id" | "user_id", id: string | null, max: number | undefined) => !!id && !!max && Number((await q.query<{ n: string }>(
      `select count(*) n from integrations.jobs where provider_key = $1 and ${col} = $2 and created_at > now() - interval '1 minute'
       and id <> $3 and last_error is distinct from $4`, [key, id, job, SHARE_REFUSAL])).rows[0].n) >= max;
    if (await share("tenant_id", ctx.tenantId, lim.perTenantPerMinute) || await share("user_id", ctx.userId, lim.perUserPerMinute))
      return refuse("rate_limited", SHARE_REFUSAL, "rate_limited");
    // Fixed one-minute window, kept below the provider's cap.
    const fresh = now() - +s.window_start >= 60_000;
    const count = fresh ? 1 : s.window_count + 1;
    if (count > lim.perMinute) return refuse("rate_limited", `Over our limit of ${lim.perMinute} calls a minute`, "rate_limited");
    await q.query("update integrations.provider_state set window_start = case when $2 then now() else window_start end, window_count = $3, updated_at = now() where provider_id = $1",
      [id, fresh, count]);
    return { id, job } as const;
  });
}

/** What the super admin's incident names as affected, from the contracts the provider serves (never a business's words). */
const AREA: Record<Port, string> = { data: "Prospect data", outreach: "Email sequences", calling: "Calls and texts", calendar: "Calendar booking", mailbox: "Mailboxes", credentials: "Hiring credential checks", discussions: "Research discussions", voice_broadcast: "Voice SMS", bulk_email: "Email newsletters", bills: "Airtime and bills", ussd: "USSD menus", number_lookup: "SMS number lookups" };
/** The product areas (in plain words) that a provider's outage affects, for the alert the super admin reads. */
export const affectedBy = (key: string): string[] => {
  const def = getAdapter(key);
  const areas = (Object.keys(def?.ports ?? {}) as Port[]).map((p) => AREA[p]);
  if (def?.mail) areas.push("Platform email");
  return areas.length ? areas : ["Integrations"];
};
const fallbackNote = (key: string) => getAdapter(key)?.ports.data
  ? "Businesses get the next provider on their route, or stored data where there is some."
  : "Businesses see a plain “try again” message; nothing is charged for calls that didn’t go through.";

/** Records the outcome on the job, the breaker and the provider's status, and alerts the console when it goes down. */
async function settle(key: string, providerId_: string, job: number, attempts: number, err: ProviderError | null, lim: Limits, accountScoped = false) {
  await asPlatform(async (q) => {
    // A business's own account refused its key: that's this business's connection (marked for reconnect by the caller),
    // not the provider failing, so it doesn't count against the provider's health or alert the console.
    if (err?.kind === "auth" && accountScoped) {
      await q.query("update integrations.jobs set status = 'failed', attempts = $2, finished_at = now(), last_error = $3 where id = $1", [job, attempts, clean(err.message)]);
      return;
    }
    if (!err) {
      await q.query("update integrations.jobs set status = 'done', attempts = $2, finished_at = now(), last_error = null where id = $1", [job, attempts]);
      const was = (await q.query<{ status: string }>("select status from integrations.providers where id = $1", [providerId_])).rows[0]?.status;
      await q.query("update integrations.provider_state set breaker = 'closed', failures = 0, opened_at = null, updated_at = now() where provider_id = $1", [providerId_]);
      await q.query("update integrations.providers set status = 'connected', last_error = null where id = $1", [providerId_]);
      if (was && was !== "connected") await publish(q, { type: "integration.status_changed", tenantId: null, payload: { providerKey: key, from: was, to: "connected" } });
      return;
    }
    await q.query("update integrations.jobs set status = 'failed', attempts = $2, finished_at = now(), last_error = $3 where id = $1", [job, attempts, clean(err.message)]);
    if (err.kind === "timeout" && lim.timeoutsTrip === false) return; // see Limits.timeoutsTrip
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
    if (was !== status) await publish(q, { type: "integration.status_changed", tenantId: null, payload: { providerKey: key, from: was ?? "connected", to: status } });
    // Every trip (not only a status change) opens an incident, so a re-trip after the admin resolved the last one is
    // seen again. openSystemIncident keeps it to one open incident per failure. The scheduled job sends it to Slack/email.
    await openSystemIncident(q, { title: `${key} ${status === "disconnected" ? "rejected our key" : "is failing"}`, affected: affectedBy(key),
      summary: `Calls are paused for ${Math.round(lim.coolDownMs / 1000)} s, then retried. ${fallbackNote(key)} Last error: ${clean(err.message)}` });
  });
}

/**
 * Runs one provider call as a job: admitted past the breaker and the rate limit, tried up to maxAttempts times with
 * a timeout each, backing off between tries (or waiting as long as the provider asks, within the budget).
 */
export async function runProviderJob<T>(key: string, ctx: CallCtx, operation: string, payload: unknown,
  exec: (signal: AbortSignal) => Promise<T>, bill: (r: T) => Bill = () => ({ credits: 0, costCents: 0 }), opts: { accountScoped?: boolean; limits?: Partial<Limits> } = {}): Promise<T> {
  // A caller may widen limits for a slow kind of call (an AI model answer takes tens of seconds, a data lookup two).
  const lim: Limits = { ...limitsFor(key), ...opts.limits };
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
      await settle(key, a.id, a.job, attempt, null, lim, opts.accountScoped);
      return value;
    } catch (e) {
      // Our deadline fired: whatever the adapter threw on abort, it's a timeout.
      last = ac.signal.aborted && !(e instanceof ProviderError && e.kind === "timeout") ? new ProviderError("timeout", `No answer within ${lim.timeoutMs / 1000} s`)
        : e instanceof ProviderError ? e : new ProviderError("network", e instanceof Error ? e.message : "Network error");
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
  // An operation the provider doesn't offer says nothing about its health: no breaker count, no incident.
  if (last!.kind === "unsupported") {
    await asPlatform((q) => q.query("update integrations.jobs set status = 'failed', finished_at = now(), last_error = $2 where id = $1", [a.job, clean(last!.message)]));
    throw last!;
  }
  await settle(key, a.id, a.job, lim.maxAttempts, last, lim, opts.accountScoped);
  throw last!;
}

// ---------- Background jobs (provider sync, retention) ----------

/**
 * Queues a background provider job (sync, retention) in the caller's transaction, so it only exists if the
 * caller's work commits.
 */
export async function enqueue(q: Queryable, j: { providerKey: string; operation: string; payload?: unknown; runAfter?: Date; maxAttempts?: number }) {
  await q.query("insert into integrations.jobs(provider_key, operation, payload, run_after, max_attempts) values ($1,$2,$3,$4,$5)",
    [j.providerKey, j.operation, JSON.stringify(j.payload ?? {}), j.runAfter ?? new Date(now()), j.maxAttempts ?? 3]);
}

/** A background job handler for one kind of provider job. */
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
