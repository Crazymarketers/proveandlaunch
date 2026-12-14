import "server-only";
import type { Limits } from "./ports";
import { ProviderError, runProviderJob, type CallCtx } from "./runtime";

/**
 * How every AI model call runs (AI layer map R4, docs/ai-layer-map.md). A model call is a provider call like any
 * other, so it goes through the same runtime as the data and calling providers: a job row, a deadline per try, retries
 * with backoff on busy or failed answers, a rate limit, the circuit breaker, the console's pause switch, an incident
 * when the provider keeps failing, and one row per try in integrations.provider_calls with the business it was for.
 * Before this, the sales writer and the research model were called directly, so a provider outage was invisible on
 * the console and every request kept waiting for its own timeout.
 *
 * The two model providers are the rows the console already shows: "assistant_llm" (the sales assistant's writer, a
 * Worker secret) and "research_llm" (the research model, a vault key). Businesses never see either name.
 */

/** The AI model providers, as keyed in integrations.providers. */
export type ModelProvider = "assistant_llm" | "research_llm";

/**
 * Limits for a model answer. A structured answer takes 10–40 s, so the 8 s default for data lookups would time out
 * nearly every call. Two tries only: a retry costs a whole answer, and the Anthropic writer already falls back to
 * another model on the server side. 120 a minute stays well under both providers' lowest published tier.
 */
export const MODEL_LIMITS: Partial<Limits> = { perMinute: 120, timeoutMs: 60_000, maxAttempts: 2, breakerAfter: 5, coolDownMs: 60_000, budgetMs: 130_000,
  // One business gets a quarter of the shared minute and one person a twelfth, so nobody can lock the others out (S-115).
  perTenantPerMinute: 30, perUserPerMinute: 10, timeoutsTrip: false };

/**
 * Limits per model provider. The research model is called in bursts by one background preparation (a use case, a
 * panel plan, a discussion read, then one call per persona group); when a call is refused the research falls back to
 * its rules-based writer, which is weaker but never blocks. A person isn't the limit there (background calls have none).
 */
export const MODEL_LIMITS_BY_PROVIDER: Record<ModelProvider, Partial<Limits>> = {
  assistant_llm: MODEL_LIMITS,
  // The same quarter share as the writer (S-118), so two businesses preparing at once can't use up the minute.
  research_llm: { ...MODEL_LIMITS, perTenantPerMinute: 30, perUserPerMinute: 30 },
};

/** Who the answer is for, and why: the business and person (for the call log and rate limits) and the purpose label. */
export type ModelCall = { provider: ModelProvider | `test_${string}`; ctx: CallCtx; purpose: string };

/**
 * Runs one model call through the provider runtime. `exec` gets the runtime's abort signal and must pass it to the
 * HTTP call, so a call that runs past the deadline is actually cut off. Failures come back as ProviderError, with
 * "circuit_open" when the console has paused the model or the breaker is open (no request is made then).
 */
export async function runModelCall<T>(c: ModelCall, exec: (signal: AbortSignal) => Promise<T>): Promise<T> {
  // The payload is only what the job row needs to be understood later: never the prompt, which holds business data.
  const out = await runProviderJob(c.provider, c.ctx, c.purpose, { purpose: c.purpose }, async (signal): Promise<{ value: T } | { unusable: ProviderError }> => {
    try { return { value: await exec(signal) }; }
    catch (e) {
      const f = modelFailure(e);
      // The provider answered, but the answer was refused, cut off or off-schema. That's the model, not an outage: it
      // is logged as answered and doesn't count towards the breaker, and the caller still gets the failure.
      // A 4xx other than a refused key or a busy answer is the same: the provider is up and turned down this one request
      // (often because of what one business asked, such as a content filter or a too-long context), so it must not
      // open the breaker that every business shares (S-115, S-117).
      if (f.kind === "bad_request") return { unusable: f };
      throw f;
    }
  }, () => ({ credits: 0, costCents: 0 }), { limits: MODEL_LIMITS_BY_PROVIDER[c.provider as ModelProvider] ?? MODEL_LIMITS });
  if ("unusable" in out) throw out.unusable;
  return out.value;
}

/**
 * Sorts a model client's error into the runtime's failure kinds, so the right ones are retried (busy, overloaded,
 * network) and the right ones open the breaker at once (a refused key). Reads only the HTTP status and the error
 * name: the message may quote the request, so it is cut short and never holds the prompt.
 */
export function modelFailure(e: unknown): ProviderError {
  if (e instanceof ProviderError) return e;
  const err = e as { status?: unknown; name?: unknown; message?: unknown; headers?: unknown } | null;
  const status = typeof err?.status === "number" ? err.status : null;
  const msg = typeof err?.message === "string" ? err.message.slice(0, 200) : "";
  if (status === 401 || status === 403) return new ProviderError("auth", `Model provider refused the key (${status})`);
  if (status === 429) return new ProviderError("rate_limited", "Model provider is busy", retryAfter(err?.headers));
  // 529 is Anthropic's "overloaded"; 408 a provider-side timeout. Both are worth one more try.
  if (status === 408) return new ProviderError("timeout", "Model provider timed out");
  if (status !== null && (status >= 500 || status === 529)) return new ProviderError("server", `Model provider answered ${status}`);
  // 3xx too: the research endpoint is called with redirect "manual", so a redirect is refused, not followed.
  if (status !== null && (status >= 400 || (status >= 300 && status < 400))) return new ProviderError("bad_request", `Model provider answered ${status}`);
  if (err?.name === "AbortError" || err?.name === "APIUserAbortError" || err?.name === "TimeoutError") return new ProviderError("timeout", "Model answer took too long");
  // Plain fetch (the research client) throws a TypeError when it can't connect (S-119); the SDK has its own names.
  if (err?.name === "APIConnectionError" || err?.name === "APIConnectionTimeoutError" || e instanceof TypeError) return new ProviderError("network", "Could not reach the model provider");
  // An answer that arrived but was cut off, refused or off-schema: not the provider failing, so no retry and no breaker
  // count. A fixed reason only: a parse or schema error can quote the model's answer, which may name a lead (S-116).
  return new ProviderError("bad_request", /stopped: [a-z_]+$/.test(msg) ? `Model answer ${msg.slice(msg.lastIndexOf("stopped:"))}` : "Model answer was unusable");
}

/** The provider's retry-after in milliseconds, capped at a minute, when it sent one. */
function retryAfter(headers: unknown): number | undefined {
  const get = (k: string) => (headers instanceof Headers ? headers.get(k) : headers && typeof headers === "object" ? (headers as Record<string, unknown>)[k] : null);
  const v = Number(get("retry-after"));
  return Number.isFinite(v) && v > 0 ? Math.min(60_000, Math.round(v * 1000)) : undefined;
}
