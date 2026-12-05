import { runLlm } from "./llm";
import { EngineNotConfigured, EngineNotFound, type EngineOptions, type EngineOutput, type EngineRef, type EngineStatus, type ResearchEngine } from "../contract";
import { STAGES, type ModelType, type ResearchResultInput, type RunPlan, type Stage, type TranscriptInput } from "../types";

/**
 * The client for the engine services (one FastAPI service per engine; see the engine services design, "Contract
 * additions for the research adapters"). Every engine adapter is one of these with its own scenario.
 *
 * - Runs are created unstarted (start: false), then started, so a retried job never starts two runs.
 * - Every call after create carries the business in X-Tenant-Id; the service answers 404 for anyone else.
 * - The service token lives in server env only and is never put in a result, an error or a log line.
 * - The service's answer is outside our trust boundary: the module checks it against ResearchResultSchema.
 */

const TIMEOUT_MS = 10_000;
/** A run's time budget on the engine: the module stops runs after 2 hours too. */
export const MAX_SECONDS = 7200;
/**
 * Engine services carry a bearer token, so they are reached over https, except on this machine or on a private service
 * name with no dots (a container network, never the public internet).
 */
export function engineUrlOk(u: string): boolean {
  let x: URL;
  try { x = new URL(u); } catch { return false; }
  if (x.username || x.password) return false;
  if (x.protocol === "https:") return true;
  return x.protocol === "http:" && (["localhost", "127.0.0.1", "[::1]"].includes(x.hostname) || /^[a-z0-9-]+$/i.test(x.hostname));
}

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * What a scenario returns in `result`: the research (a ResearchResult without runMetadata), the protocol transcript
 * (speakers are persona keys, "critic" or "moderator"), and facts about the run.
 */
type ScenarioAnswer = {
  research: Omit<ResearchResultInput, "runMetadata">;
  transcript: TranscriptInput;
  meta: { model_type: string; engine_commit: string; llm_model: string; persona_count: number; rounds: number; duration_ms: number };
};
type RunView = {
  run_id: string; status: string; phase: string | null; partial: boolean; result: ScenarioAnswer | null;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
};
/** Which engine service a model runs on: engine key, research model, scenario name and the env var with its base URL. */
/** How to reach one engine service: its key, base URL, token and timeout. */
export type HttpEngineConfig = {
  key: string;
  modelType: ModelType;
  scenario: string;
  /** Env var holding the service's base URL. */
  urlEnv: string;
};

/** The engine service answered with an HTTP error status. */
export class EngineHttpError extends Error { constructor(public status: number) { super(`Research engine answered HTTP ${status}`); } }

/** A generic engine adapter for the engine services' shared HTTP API (create, run, status, results, cancel). Every call carries the service token and the business id.. */
export function httpEngine(cfg: HttpEngineConfig, o: EngineOptions = {}): ResearchEngine {
  const f = o.fetch ?? fetch;
  const conf = () => {
    const baseUrl = (o.url ?? process.env[cfg.urlEnv] ?? "").replace(/\/+$/, "");
    const token = o.token ?? process.env.ENGINE_SERVICE_TOKEN ?? "";
    if (!engineUrlOk(baseUrl) || token.length < 32) throw new Error(`Research engine "${cfg.key}" is not configured`);
    return { baseUrl, token };
  };

  async function call<T>(method: "GET" | "POST", path: string, tenantId: string | null, body?: unknown, okStatuses: number[] = []): Promise<{ status: number; data: T | null }> {
    const { baseUrl, token } = conf();
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: "application/json" };
    if (tenantId) headers["x-tenant-id"] = tenantId;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await f(`${baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" });
    if (res.status === 404) throw new EngineNotFound();
    if (res.status === 503) throw new EngineNotConfigured();
    if (!res.ok && !okStatuses.includes(res.status)) throw new EngineHttpError(res.status);
    const text = await res.text();
    let data: T | null = null;
    try { data = text ? (JSON.parse(text) as T) : null; } catch { throw new EngineHttpError(res.status); }
    return { status: res.status, data };
  }

  const runPath = (ref: EngineRef) => {
    if (!RUN_ID.test(ref.experimentId)) throw new EngineNotFound();
    return `/runs/${ref.experimentId}`;
  };

  return {
    key: cfg.key,
    modelTypes: [cfg.modelType],

    async createExperiment(plan: RunPlan) {
      if (plan.modelType !== cfg.modelType) throw new Error(`Engine "${cfg.key}" doesn't run ${plan.modelType}`);
      if (!(plan.limits.maxTokens > 0)) throw new Error("No token cap for this run");
      // The approved focus group (persona keys only, never our ids), the evidence without links, the protocol and, for
      // Market, our public figures. The token cap is the estimate the business accepted.
      const { data } = await call<{ run_id?: unknown }>("POST", "/runs", null, {
        tenant_id: plan.tenantId, scenario: cfg.scenario, start: false,
        inputs: {
          brief: plan.brief, audience: plan.audience, inputs: plan.inputs,
          focus_group: plan.focusGroup, evidence: plan.evidence, grounding: plan.grounding, protocol: plan.protocol,
          ...(plan.market ? { market: plan.market } : {}),
        },
        limits: { max_tokens: plan.limits.maxTokens, max_seconds: MAX_SECONDS },
        ...(await runLlm(o)),
      });
      const id = data?.run_id;
      if (typeof id !== "string" || !RUN_ID.test(id)) throw new Error("The research engine didn't return a run id");
      return id;
    },

    async run(ref) {
      // 409: already started (a retried job after the start went through). Anything else unexpected throws.
      await call("POST", `${runPath(ref)}/start`, ref.tenantId, {}, [409]);
    },

    async getStatus(ref): Promise<EngineStatus> {
      const { data } = await call<RunView>("GET", runPath(ref), ref.tenantId);
      return statusOf(data);
    },

    async getResults(ref): Promise<EngineOutput> {
      const { data } = await call<RunView>("GET", runPath(ref), ref.tenantId);
      const s = statusOf(data);
      if (s.status !== "complete") throw new Error("The run hasn't finished yet");
      const a = data!.result;
      if (!a || typeof a !== "object" || !a.research || !a.meta) throw new Error("The research engine returned no result");
      const u = data!.usage ?? {};
      const prompt = int(u.prompt_tokens), completion = int(u.completion_tokens);
      const centsPer1k = Number(process.env.RESEARCH_TOKEN_COST_CENTS_PER_1K) || 0;
      if (a.meta.model_type !== cfg.modelType) throw new Error("The research engine returned another model's result");
      let r: ResearchResultInput = {
        ...a.research,
        // Engines don't browse: a link they supply could point anywhere, so it is dropped. The module lists our own sources.
        evidence: Array.isArray(a.research.evidence) ? a.research.evidence.map((e) => ({ ...e, url: null })) : a.research.evidence,
        runMetadata: {
          modelType: cfg.modelType,
          engine: cfg.key,
          engineCommit: String(a.meta.engine_commit ?? "unknown").slice(0, 64),
          llmModel: String(a.meta.llm_model ?? "unknown").slice(0, 80),
          personaCount: int(a.meta.persona_count),
          rounds: int(a.meta.rounds),
          tokens: { prompt, completion, total: prompt + completion },
          cost: { amountCents: Math.ceil(((prompt + completion) / 1000) * centsPer1k), currency: "USD" },
          durationMs: int(a.meta.duration_ms),
        },
      };
      // Stopped at its token or time budget with a usable partial result: kept, but says so.
      if (data!.status === "stopped" && r.confidence) {
        r = { ...r, confidence: { level: "low", reasons: [...(r.confidence.reasons ?? []).slice(0, 4), "The run hit its budget and stopped early, so this result is partial."] } };
      }
      // The transcript is checked against the protocol by the module; a missing one fails that check.
      return { result: r, transcript: (a.transcript ?? { stages: [] }) as TranscriptInput };
    },

    async cancel(ref) {
      try { await call("POST", `${runPath(ref)}/cancel`, ref.tenantId, {}); }
      catch (e) { if (!(e instanceof EngineNotFound)) throw e; } // already gone: nothing to stop
    },
  };
}

const int = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
const STAGE_SET = new Set<string>(STAGES);

function statusOf(v: RunView | null): EngineStatus {
  if (!v || typeof v.status !== "string") throw new Error("The research engine sent an unreadable status");
  switch (v.status) {
    case "created": case "queued": return { status: "queued", percent: 0 };
    case "running": {
      const stage = (v.phase && STAGE_SET.has(v.phase) ? v.phase : "individual_evaluation") as Stage;
      return { status: stage, percent: Math.round(((STAGES.indexOf(stage) + 0.5) / STAGES.length) * 95) };
    }
    case "succeeded": return { status: "complete", percent: 100 };
    case "stopped": return v.partial && v.result ? { status: "complete", percent: 100 } : { status: "failed", percent: 0, error: "The engine stopped the run" };
    // The service's own error text never leaves the adapter.
    default: return { status: "failed", percent: 0, error: "The engine reported a failed run" };
  }
}
