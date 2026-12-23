import { randomUUID } from "node:crypto";
import { mockEngine } from "@/products/prove/research/adapters/mock";
import { PROTOCOL, type MarketContext, type ModelType, type RunPlan } from "@/products/prove/research/types";

/**
 * A fake engine service speaking the engine services HTTP contract (POST /runs with start:false, /start, /cancel,
 * GET /runs/{id} with X-Tenant-Id, phase, usage). Its scenarios answer with the mock engine's demo content, so the
 * adapters are tested against realistic results without any engine, network or LLM.
 */
export const FAKE_TOKEN = "fake-engine-service-token-0123456789abcdef";
export const FAKE_URL = "http://engine-service";

type Run = { id: string; tenant: string; scenario: string; body: Record<string, unknown>; maxTokens: number; status: string; polls: number; result?: unknown; partial: boolean };
export type FakeEngineOptions = {
  /** Answer 503 not_configured on create (the MiroFish engine without an approved Zep setup). */
  notConfigured?: boolean;
  /** End the run as failed. */
  fail?: boolean;
  /** Change the scenario's answer before it is returned. */
  tamper?: (research: Record<string, unknown>) => void;
  /** Phases reported while running, one per poll. */
  phases?: string[];
};

const SCENARIO_MODEL: Record<string, ModelType> = { reaction: "reaction", market_entry: "market" };

export function fakeEngine(o: FakeEngineOptions = {}) {
  const runs = new Map<string, Run>();
  const requests: { method: string; url: string; headers: Record<string, string>; body: unknown }[] = [];
  const phases = o.phases ?? [...PROTOCOL];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  async function answer(run: Run) {
    const model = SCENARIO_MODEL[run.scenario];
    let t = 0;
    const m = mockEngine({ now: () => t, durationMs: 1 });
    const b = run.body as Pick<RunPlan, "brief" | "audience" | "inputs" | "evidence" | "grounding" | "protocol"> & { focus_group: RunPlan["focusGroup"]; market?: MarketContext };
    const plan: RunPlan = { tenantId: run.tenant, modelType: model, brief: b.brief, audience: b.audience, inputs: b.inputs, focusGroup: b.focus_group, evidence: b.evidence,
      grounding: b.grounding, protocol: b.protocol, limits: { maxTokens: run.maxTokens }, ...(b.market ? { market: b.market } : {}) };
    const id = await m.createExperiment(plan);
    t = 10;
    const out = await m.getResults({ tenantId: run.tenant, experimentId: id });
    const r = structuredClone(out.result) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    const meta = r.runMetadata;
    delete r.runMetadata;
    // A real market scenario cites the figures it was given.
    if (model === "market" && b.market) {
      for (const mk of r.market.markets) {
        const f = b.market.markets.find((x) => x.countryCode === mk.countryCode);
        if (f?.evidenceId) mk.reasons.unshift({ text: "Internet use and income support uptake at this price.", basis: "figure", evidenceId: f.evidenceId });
      }
    }
    o.tamper?.(r);
    return { research: r, transcript: out.transcript, meta: { model_type: model, engine_commit: "985f89f49acb", llm_model: "fake-llm-1", persona_count: meta.personaCount, rounds: meta.rounds, duration_ms: 4200 } };
  }

  const fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, url: url.toString(), headers, body });
    if (url.origin !== FAKE_URL) return json(404, { error: "not_found" });
    if (headers.authorization !== `Bearer ${FAKE_TOKEN}`) return json(401, { error: "unauthorized" });

    if (method === "POST" && url.pathname === "/runs") {
      if (o.notConfigured) return json(503, { error: "not_configured" });
      if (!SCENARIO_MODEL[body.scenario]) return json(422, { error: "unknown_scenario" });
      const run: Run = { id: randomUUID(), tenant: body.tenant_id, scenario: body.scenario, body: body.inputs, maxTokens: body.limits?.max_tokens ?? 0, status: body.start === false ? "created" : "queued", polls: 0, partial: false };
      runs.set(run.id, run);
      return json(202, { run_id: run.id });
    }
    const m = url.pathname.match(/^\/runs\/([0-9a-f-]+)(\/start|\/cancel)?$/);
    const run = m ? runs.get(m[1]) : undefined;
    if (!run || headers["x-tenant-id"] !== run.tenant) return json(404, { error: "not_found" });
    if (method === "POST" && m![2] === "/start") {
      if (run.status !== "created") return json(409, { error: "not_created" });
      run.status = "queued";
      return json(202, {});
    }
    if (method === "POST" && m![2] === "/cancel") {
      if (["succeeded", "failed", "stopped", "cancelled"].includes(run.status)) return json(200, {});
      run.status = "cancelled";
      return json(202, {});
    }
    if (method === "GET" && !m![2]) {
      // Each poll moves the run on one step; the first poll after start still sees it queued.
      if (run.status === "queued" && run.polls === 0) run.polls = -1;
      else if (run.status === "queued") { run.status = "running"; run.polls = 0; }
      else if (run.status === "running") {
        run.polls++;
        if (run.polls > phases.length) {
          if (o.fail) run.status = "failed";
          else { run.status = "succeeded"; run.result = await answer(run); }
        }
      }
      const tokens = { prompt_tokens: 120_000, completion_tokens: 30_000, total_tokens: 150_000, llm_calls: 400, estimated: false };
      return json(200, {
        run_id: run.id, status: run.status, phase: run.status === "running" ? phases[Math.min(run.polls, phases.length - 1)] ?? null : null,
        partial: run.partial, result: run.result ?? null, error: run.status === "failed" ? "scenario_failed" : null, usage: tokens,
      });
    }
    return json(405, { error: "method_not_allowed" });
  };
  return { fetch, runs, requests };
}

export const fakeEngineOptions = (o: FakeEngineOptions = {}) => {
  const f = fakeEngine(o);
  return { url: FAKE_URL, token: FAKE_TOKEN, fetch: f.fetch, fake: f };
};
