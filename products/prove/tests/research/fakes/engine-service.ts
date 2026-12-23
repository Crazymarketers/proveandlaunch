import { randomUUID } from "node:crypto";
import { fakeIdeaTestAnswer } from "./idea-test-answer";
import type { IdeaTestInputs } from "@/products/prove/research/models/idea-test/inputs";

/**
 * A stand-in for an engine service (engines/<engine>/service), speaking the engines' HTTP contract in memory:
 * POST /runs (start:false), POST /runs/{id}/start, GET /runs/{id} (X-Tenant-Id), POST /runs/{id}/cancel.
 * Runs progress on the test's clock. Pass `fetch` to an HTTP adapter.
 */
export const FAKE_URL = "http://engine.test";
export const FAKE_TOKEN = "t".repeat(40);
const PHASES = ["individual_evaluation", "group_discussion", "adversarial_review", "interviews", "synthesising"];

/** The protocol transcript a real scenario returns: every persona alone, the planned rounds, the critic, one interview. */
export function fakeTranscript(inputs: Record<string, unknown>) {
  const keys = ((inputs.personas as { key: string }[] | undefined) ?? []).map((p) => p.key);
  const rounds = Number(inputs.rounds ?? 2);
  return { stages: [
    { stage: "individual_evaluation", entries: keys.map((k) => ({ speaker: k, text: "Probably would buy at the proposed price.", cites: [] })) },
    { stage: "group_discussion", entries: Array.from({ length: rounds }, (_, r) => keys.slice(0, 3).map((k) => ({ speaker: k, round: r + 1, text: "We'd want proof it books real appointments.", cites: [] }))).flat() },
    { stage: "adversarial_review", entries: [{ speaker: "critic", text: "What if it doesn't work and you've wasted the money?", cites: [] }, ...keys.slice(0, 1).map((k) => ({ speaker: k, text: "We'd try it for a month first.", cites: [] }))] },
    { stage: "interviews", entries: [{ speaker: "moderator", text: "What would change your mind?", cites: [] }, ...keys.slice(0, 1).map((k) => ({ speaker: k, text: "A free first month.", cites: [] }))] },
    { stage: "synthesising", entries: [{ speaker: "moderator", text: "Summary written from the answers above.", cites: [] }] },
  ] };
}

type Run = { id: string; tenant: string; scenario: string; inputs: Record<string, unknown>; limits: Record<string, number>; started: number | null; cancelled: boolean };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Answer = (inputs: IdeaTestInputs, run: Run) => any;

export function fakeEngineService(o: { now: () => number; durationMs?: number; answer?: Answer; end?: "succeeded" | "failed" | "stopped"; partial?: boolean } = { now: Date.now }) {
  const runs = new Map<string, Run>();
  const requests: { method: string; path: string; headers: Record<string, string>; body: unknown }[] = [];
  const duration = o.durationMs ?? 120_000;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const toInputs = (p: Record<string, any>): IdeaTestInputs => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
    problem: p.problem, market: p.market, features: p.features, segments: p.segments, personaCount: p.persona_count, horizonMonths: p.horizon_months, rounds: p.rounds, questions: p.questions ?? [],
    pricing: { currency: p.pricing.currency, proposedPrice: p.pricing.proposed_price, model: p.pricing.model, unit: p.pricing.unit ?? undefined, pricePoints: p.pricing.price_points },
    alternatives: p.alternatives.map((a: { name: string; kind: string }) => ({ name: a.name, kind: a.kind })),
  }) as IdeaTestInputs;

  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, path: url.pathname, headers, body });
    if (url.origin !== FAKE_URL) return json(502, { error: "unknown host" });
    if (headers.authorization !== `Bearer ${FAKE_TOKEN}`) return json(401, { error: "unauthorised" });
    if (method === "POST" && url.pathname === "/runs") {
      if (body?.scenario !== "idea_test") return json(422, { error: "unknown scenario" });
      const id = randomUUID();
      runs.set(id, { id, tenant: body.tenant_id, scenario: body.scenario, inputs: body.inputs, limits: body.limits, started: body.start === false ? null : o.now(), cancelled: false });
      return json(202, { run_id: id });
    }
    const m = url.pathname.match(/^\/runs\/([\w-]+)(\/start|\/cancel)?$/);
    const run = m ? runs.get(m[1]) : undefined;
    if (!run || headers["x-tenant-id"] !== run.tenant) return json(404, { error: "not found" });
    if (method === "POST" && m![2] === "/start") { if (run.started !== null) return json(409, { error: "already started" }); run.started = o.now(); return json(200, { ok: true }); }
    if (method === "POST" && m![2] === "/cancel") { run.cancelled = true; return json(200, { ok: true }); }
    if (method !== "GET" || m![2]) return json(405, { error: "method" });
    if (run.cancelled) return json(200, { run_id: run.id, status: "cancelled", result: null, partial: false });
    if (run.started === null) return json(200, { run_id: run.id, status: "created", result: null });
    const frac = (o.now() - run.started) / duration;
    if (frac < 1) return json(200, { run_id: run.id, status: "running", phase: PHASES[Math.min(PHASES.length - 1, Math.floor(frac * PHASES.length))], percent: Math.floor(frac * 100) });
    const end = o.end ?? "succeeded";
    const inputs = toInputs(run.inputs);
    const answer = end === "failed" && !o.partial ? null : (o.answer ?? ((i) => fakeIdeaTestAnswer(i, { partial: end !== "succeeded" })))(inputs, run);
    const result = answer && typeof answer === "object" && !("transcript" in answer) ? { ...answer, transcript: fakeTranscript(run.inputs) } : answer;
    return json(200, {
      run_id: run.id, status: end, result, partial: end !== "succeeded" && !!o.partial, error: end === "failed" ? "boom" : null,
      usage: { prompt_tokens: 120_000, completion_tokens: 30_000, total_tokens: 150_000, llm_calls: 500, estimated: false },
    });
  }) as typeof fetch;

  return { fetch: fetchFn, runs, requests, url: FAKE_URL, token: FAKE_TOKEN };
}
