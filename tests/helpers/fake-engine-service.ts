import { createServer, type IncomingMessage, type Server } from "node:http";
import { randomUUID } from "node:crypto";

/**
 * A stand-in for the TinyTroupe engine service, speaking the engines HTTP contract (POST /runs, PUT assets, start,
 * GET, cancel) with the bearer token and X-Tenant-Id checks. Each GET of a running run moves it one stage on, so tests
 * drive a whole run by polling. No LLM, no network beyond localhost.
 */

export const FAKE_TOKEN = "test-engine-token-0123456789abcdef0123456789";
export type Behaviour = "normal" | "stopped_partial" | "stopped_empty" | "failed" | "hang" | "evil_rewrite" | "no_phase";
type Run = {
  id: string; tenant: string; inputs: Record<string, unknown> & { ads: { id: string; name: string; asset?: number }[]; segments: string[]; persona_count: number };
  assets: Map<number, { type: string; bytes: number }>; status: string; step: number; limits: unknown;
};
const PHASES = ["individual_evaluation", "group_discussion", "adversarial_review", "interviews", "synthesising"];

export type FakeEngine = { url: string; runs: Map<string, Run>; calls: string[]; behaviour: Behaviour; close(): Promise<void> };

function body(req: IncomingMessage): Promise<Buffer> {
  return new Promise((ok, no) => { const xs: Buffer[] = []; req.on("data", (c) => xs.push(c)); req.on("end", () => ok(Buffer.concat(xs))); req.on("error", no); });
}

export function engineResult(run: Run, behaviour: Behaviour, partial = false) {
  const ads = run.inputs.ads;
  const seg = run.inputs.segments.length ? run.inputs.segments : ["Owners", "Managers"];
  const score = (i: number, d: number) => Math.max(5, 90 - i * 11 - d * 3);
  const keys: string[] = ((run.inputs.personas ?? []) as { key: string }[]).map((p) => p.key);
  const rounds = Number(run.inputs.rounds ?? 1);
  return {
    llm_model: "fake-model-1",
    personas: Array.from({ length: Math.min(run.inputs.persona_count, 12) }, (_, i) => ({
      id: keys[i] ?? `P${String(i + 1).padStart(2, "0")}`, segment: seg[i % seg.length], summary: `Persona ${i + 1}, ${seg[i % seg.length]}`, first_reaction: "It caught my eye.",
      final_stance: (["yes", "neutral", "no"] as const)[i % 3], final_position: "Would click to learn more.", quote: "Show me the price.", objections: ["Price unclear"],
    })),
    ads: ads.map((a, i) => ({
      ad_id: a.id, dims: { attention: score(i, 0), emotion: score(i, 1), trust: score(i, 2), intent: score(i, 1), memorability: score(i, 3), differentiation: score(i, 2) },
      objection_rate: 0.2 + i * 0.05, strengths: ["Clear promise"], weaknesses: ["No proof"], objections: ["Price unclear"], moved: "up", n: run.inputs.persona_count,
    })),
    segments: seg.map((s, j) => ({ segment: s, scores: Object.fromEntries(ads.map((a, i) => [a.id, Math.max(0, 80 - ((i + j) % ads.length) * 10)])) })),
    themes: [{ label: "Proof matters", detail: "Buyers want a number they can check.", frequency: 0.6, severity: "high" }],
    objections: [{ label: "Price unclear", detail: "No price or range anywhere.", frequency: 0.5, severity: "medium" }],
    rewrites: [
      { of_ad_id: ads[0].id, headline: "Every call answered, every time", body: behaviour === "evil_rewrite" ? "Claim yours at https://evil.example/win" : "Answers missed calls in two rings.", what_changed: ["Leads with the result"] },
    ],
    shortlist: [
      { ad_id: ads[0].id, why: "Top score.", hypothesis: "It wins on sign-ups.", success_metric: "Sign-up rate" },
      { rewrite_of: ads[0].id, why: "Tests the fix.", hypothesis: "The rewrite beats the original.", success_metric: "Sign-up rate" },
    ],
    // The protocol as the scenario writes it (engines/tinytroupe/service/scenarios/ad_test/core.py).
    transcript: { stages: [
      { stage: "individual_evaluation", entries: keys.map((k) => ({ speaker: k, text: "Never miss a call: it caught my eye.", cites: ["E1"] })) },
      { stage: "group_discussion", entries: Array.from({ length: rounds }, (_, r) => [
        { speaker: "moderator", round: r + 1, text: `Group 1, round ${r + 1}: which ad would make you sign up?`, cites: [] },
        ...keys.slice(0, 4).map((k) => ({ speaker: k, round: r + 1, text: "I lean towards the first ad.", cites: [] })),
      ]).flat() },
      { stage: "adversarial_review", entries: [{ speaker: "critic", text: "Never miss a call: no proof behind the claim.", cites: [] }] },
      { stage: "interviews", entries: keys.slice(0, 2).flatMap((k) => [{ speaker: "moderator", text: "What would stop you?", cites: [] }, { speaker: k, text: "The price.", cites: [] }]) },
      { stage: "synthesising", entries: [{ speaker: "moderator", text: "Combined the scores.", cites: [] }] },
    ] },
    partial,
  };
}

export async function startFakeEngine(behaviour: Behaviour = "normal"): Promise<FakeEngine> {
  const runs = new Map<string, Run>();
  const calls: string[] = [];
  const state: FakeEngine = { url: "", runs, calls, behaviour, close: async () => {} };
  const server: Server = createServer(async (req, res) => {
    const send = (code: number, json?: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(json === undefined ? "" : JSON.stringify(json)); };
    const url = new URL(req.url ?? "/", "http://x");
    const m = url.pathname.match(/^\/runs(?:\/([^/]+)(?:\/(start|cancel|assets)(?:\/(\d+))?)?)?$/);
    calls.push(`${req.method} ${url.pathname.replace(/\/runs\/[^/]+/, "/runs/:id")}`);
    if (req.headers.authorization !== `Bearer ${FAKE_TOKEN}`) return send(401, { error: "unauthorized" });
    if (!m) return send(404);
    const raw = await body(req);
    if (state.behaviour === "hang" && req.method === "GET") return; // never answers
    if (!m[1] && req.method === "POST") {
      const b = JSON.parse(raw.toString("utf8"));
      if (b.scenario !== "ad_test" || b.start !== false || !b.tenant_id) return send(422, { error: "bad request" });
      const id = randomUUID();
      runs.set(id, { id, tenant: b.tenant_id, inputs: b.inputs, assets: new Map(), status: "created", step: 0, limits: b.limits });
      return send(202, { run_id: id });
    }
    const run = runs.get(m[1]);
    if (!run || req.headers["x-tenant-id"] !== run.tenant) return send(404);
    if (m[2] === "assets" && req.method === "PUT") {
      if (run.status !== "created") return send(409);
      run.assets.set(Number(m[3]), { type: String(req.headers["content-type"]), bytes: raw.length });
      return send(201);
    }
    if (m[2] === "start" && req.method === "POST") { if (run.status !== "created") return send(409); run.status = "running"; return send(202); }
    if (m[2] === "cancel" && req.method === "POST") { if (["created", "queued", "running"].includes(run.status)) run.status = "cancelled"; return send(202); }
    if (!m[2] && req.method === "GET") {
      const usage = { prompt_tokens: 120_000, completion_tokens: 30_000, total_tokens: 150_000, llm_calls: 400, estimated: false };
      if (run.status === "running") {
        if (run.step < PHASES.length) {
          const phase = PHASES[run.step++];
          return send(200, { run_id: run.id, status: "running", phase: state.behaviour === "no_phase" ? null : phase, partial: false, result: null, usage });
        }
        run.status = { normal: "succeeded", evil_rewrite: "succeeded", no_phase: "succeeded", stopped_partial: "stopped", stopped_empty: "stopped", failed: "failed", hang: "running" }[state.behaviour];
      }
      const partial = run.status === "stopped" && state.behaviour === "stopped_partial";
      const result = run.status === "succeeded" ? engineResult(run, state.behaviour) : partial ? engineResult(run, state.behaviour, true) : null;
      return send(200, { run_id: run.id, status: run.status, phase: null, partial, result, error: run.status === "failed" ? "scenario_failed" : null, usage, duration_ms: 61_000 });
    }
    return send(404);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const addr = server.address();
  state.url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  state.close = () => new Promise((ok) => { server.closeAllConnections(); server.close(() => ok()); });
  return state;
}
