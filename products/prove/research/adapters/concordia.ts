/**
 * HTTP adapter for the Concordia engine service (engines/concordia). Speaks the engines' HTTP contract: POST /runs with
 * start:false, POST /runs/{id}/start, GET /runs/{id} with the business in X-Tenant-Id, POST /runs/{id}/cancel.
 * Generic over Concordia scenarios: SCENARIOS maps a research model to its scenario, so another model routed here later
 * adds one entry.
 *
 * The run follows the shared research layer's plan: the approved focus group (persona keys P01..., never our ids), the
 * gathered evidence (no links), the protocol (rounds, interviews, questions) and the token cap the business accepted.
 * The answer comes back with the protocol transcript, which the research module checks before anything is stored.
 *
 * Stateless, like a Worker: the engine reference we hand back carries the engine's run id, the business, and the few
 * input facts the answer is checked against (prices sent, market, horizon, rounds, the contact details the business
 * wrote). It is never shown to anyone.
 */
import { runLlm } from "./llm";
import { EngineNotFound, type EngineOptions, type EngineOutput, type EngineRef, type EngineStatus, type ResearchEngine } from "../contract";
import { cleanText, neutralize } from "@/shared/security/prompt-guard";
import { PROTOCOL, type ModelType, type RunPlan, type Stage, type TranscriptInput } from "../types";
import { isIdeaTestInputs, type IdeaTestInputs } from "../models/idea-test/inputs";
import { contactsIn, mapIdeaTestAnswer } from "../models/idea-test/map";

/** Which research models the Concordia service runs, and the scenario name it expects. */
export const SCENARIOS: Partial<Record<ModelType, string>> = { idea_test: "idea_test" };
const MAX_SECONDS = 2 * 3600;
const TIMEOUT_MS = 10_000;

/** Options for the Idea test engine adapter: base URL and service token (default from env). */
export type ConcordiaOptions = EngineOptions & { url?: string; token?: string };
type Ref = {
  v: 1; r: string; t: string; m: ModelType; c: number;
  i: Pick<IdeaTestInputs, "market" | "pricing" | "horizonMonths" | "personaCount" | "rounds">;
  a: string[];
};

const encode = (s: Ref) => "cc_" + Buffer.from(JSON.stringify(s)).toString("base64url");
function decode(ref: EngineRef): Ref {
  if (!ref.experimentId.startsWith("cc_")) throw new EngineNotFound();
  let s: Ref;
  try { s = JSON.parse(Buffer.from(ref.experimentId.slice(3), "base64url").toString("utf8")); } catch { throw new EngineNotFound(); }
  if (s?.v !== 1 || s.t !== ref.tenantId || typeof s.r !== "string" || !/^[\w-]{1,64}$/.test(s.r) || !SCENARIOS[s.m]) throw new EngineNotFound();
  return s;
}

/** Config from the environment: the service URL and its token. Without both, the model stays on the demo engine. */
export function concordiaConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return !!env.RESEARCH_CONCORDIA_URL && !!env.ENGINE_SERVICE_TOKEN && env.ENGINE_SERVICE_TOKEN.length >= 32;
}

/** Text from outside (people, web pages, the business): control characters stripped, instruction-like lines removed. */
const text = (x: string | null | undefined, max: number) => (x ? neutralize(cleanText(x, max)).text : "");
const opt = (x: string | null | undefined, max: number) => text(x, max) || null;
const list = (xs: string[] | undefined, max: number) => (xs ?? []).slice(0, 8).map((x) => text(x, max)).filter(Boolean);

/** Business text goes to the engine in clearly separate fields; the scenario fences it before any persona sees it. */
function payload(plan: RunPlan, i: IdeaTestInputs) {
  const { brief, audience } = plan;
  const personas = plan.focusGroup.personas.map((p) => ({
    key: p.key, segment: text(p.segment, 120) || "Buyers", label: text(p.label, 120) || p.key, role: text(p.role, 120) || "Buyer",
    demographics: { age_band: opt(p.demographics.ageBand, 40), location: opt(p.demographics.location, 80), company_size: opt(p.demographics.companySize, 40), industry: opt(p.demographics.industry, 80) },
    income: opt(p.income, 80), needs: list(p.needs, 200), habits: list(p.habits, 200), objections: list(p.objections, 200), evidence_refs: p.evidenceRefs.slice(0, 20),
  }));
  return {
    idea: brief, problem: i.problem, market: i.market,
    target_customer: { description: audience.description, industries: audience.industries, company_sizes: audience.companySizes, locations: audience.locations, job_titles: audience.jobTitles },
    pricing: { currency: i.pricing.currency, proposed_price: i.pricing.proposedPrice, model: i.pricing.model, unit: i.pricing.unit ?? null, price_points: i.pricing.pricePoints },
    alternatives: i.alternatives.map((a) => ({ name: a.name, kind: a.kind, description: a.description ?? null, price: a.price ?? null })),
    features: i.features, segments: i.segments, horizon_months: i.horizonMonths,
    // The approved focus group, exactly as frozen at approval, and the protocol settings.
    persona_count: personas.length, personas, rounds: plan.protocol.rounds, interviews: plan.protocol.interviews, questions: plan.protocol.questions.map((q) => text(q, 300)).filter(Boolean),
    evidence: plan.evidence.slice(0, 60).map((x) => ({ ref: x.ref, title: text(x.title, 300) || x.ref, snippet: text(x.snippet, 1200), kind: x.kind, published_at: x.publishedAt })),
    grounding: plan.grounding.slice(0, 12).map((g) => ({ segment: text(g.segment, 120), phrases: g.phrases.slice(0, 10).map((x) => ({ text: text(x.text, 300), category: text(x.category, 40), share: x.share })) })),
  };
}

// Contact details and the fence: transcript text may only repeat contacts the business wrote, and never the fence.
const CONTACT = /\bhttps?:\/\/[^\s<>"')]+|\bwww\.[^\s<>"')]+|[\w.+-]+@[\w-]+\.[\w.-]+|\+?\d[\d\s().-]{7,}\d/gi;
const FENCE = /⟦|⟧|BUSINESS_TEXT/g;
const scrub = (t: string, allowed: Set<string>) =>
  t.replace(FENCE, "").replace(CONTACT, (c) => (allowed.has(contactsIn([c])[0] ?? "") ? c : "[removed]")).slice(0, 2000);

/** The engine's transcript, trimmed to the shape the protocol check reads. Anything malformed is left for that check to refuse. */
function transcriptOf(result: unknown, allowed: Set<string>): TranscriptInput {
  const t = (result as { transcript?: { stages?: unknown } } | null)?.transcript;
  if (!t || !Array.isArray(t.stages)) return { stages: [] } as unknown as TranscriptInput;
  return {
    stages: t.stages.slice(0, 10).map((st: { stage?: unknown; entries?: unknown }) => ({
      stage: st?.stage as TranscriptInput["stages"][number]["stage"],
      entries: (Array.isArray(st?.entries) ? st.entries : []).slice(0, 2000).map((e: { speaker?: unknown; round?: unknown; text?: unknown; cites?: unknown }) => ({
        speaker: String(e?.speaker ?? ""),
        ...(typeof e?.round === "number" ? { round: e.round } : {}),
        text: scrub(String(e?.text ?? ""), allowed),
        cites: Array.isArray(e?.cites) ? e.cites.slice(0, 10).map(String) : [],
      })),
    })),
  };
}

/**
 * The Idea test engine adapter (Concordia service over HTTP). Answers are mapped and validated before they're stored.
 */
export function concordiaEngine(o: ConcordiaOptions = {}): ResearchEngine {
  const now = o.now ?? Date.now;
  const doFetch = o.fetch ?? fetch;
  const base = () => {
    const url = o.url ?? process.env.RESEARCH_CONCORDIA_URL;
    const token = o.token ?? process.env.ENGINE_SERVICE_TOKEN;
    if (!url || !token) throw new Error("The Concordia engine service isn't configured");
    return { url: url.replace(/\/+$/, ""), token };
  };
  async function call(method: string, path: string, s: { t: string } | null, body?: unknown) {
    const { url, token } = base();
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: "application/json" };
    if (s) headers["x-tenant-id"] = s.t;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await doFetch(`${url}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual" });
    return res;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function read(s: Ref): Promise<any> {
    const res = await call("GET", `/runs/${encodeURIComponent(s.r)}`, s);
    if (res.status === 404) throw new EngineNotFound();
    if (!res.ok) throw new Error(`Concordia service answered ${res.status}`);
    return res.json();
  }
  /** A run that ended early still counts if it kept a usable partial answer (the module checks it fully). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const usablePartial = (b: any) => (b.status === "stopped") && b.partial === true && b.result && typeof b.result === "object";

  return {
    key: "concordia",
    modelTypes: Object.keys(SCENARIOS) as ModelType[],

    async createExperiment(plan: RunPlan) {
      const { tenantId, modelType, brief, audience, inputs } = plan;
      const scenario = SCENARIOS[modelType];
      if (!scenario) throw new Error("This research model doesn't run on Concordia");
      if (!isIdeaTestInputs(inputs)) throw new Error("An Idea test needs its own inputs");
      // The engine stops at the estimate the business accepted, so a run never costs more than that.
      if (!(plan.limits.maxTokens > 0)) throw new Error("No token cap for this run");
      if (!plan.focusGroup.personas.length) throw new Error("No approved focus group for this run");
      const body = payload(plan, inputs);
      const res = await call("POST", "/runs", null, {
        tenant_id: tenantId, scenario, inputs: body, limits: { max_tokens: plan.limits.maxTokens, max_seconds: MAX_SECONDS }, start: false,
        ...(await runLlm(o)),
      });
      if (res.status !== 202 && res.status !== 201 && res.status !== 200) throw new Error(`Concordia service answered ${res.status}`);
      const runId = String(((await res.json()) as { run_id?: unknown }).run_id ?? "");
      if (!/^[\w-]{1,64}$/.test(runId)) throw new Error("Concordia service sent no usable run id");
      return encode({
        v: 1, r: runId, t: tenantId, m: modelType, c: now(),
        i: { market: inputs.market, pricing: inputs.pricing, horizonMonths: inputs.horizonMonths, personaCount: body.persona_count, rounds: plan.protocol.rounds },
        a: contactsIn([brief, audience.description, inputs.problem, inputs.pricing.unit ?? "", ...inputs.alternatives.flatMap((x) => [x.name, x.description ?? "", x.price ?? ""]), ...inputs.features]),
      });
    },

    async run(ref) {
      const s = decode(ref);
      const res = await call("POST", `/runs/${encodeURIComponent(s.r)}/start`, s);
      if (res.status === 404) throw new EngineNotFound();
      // 409: already started (a retried job). Anything else that isn't success is retried by the job.
      if (!res.ok && res.status !== 409) throw new Error(`Concordia service answered ${res.status}`);
    },

    async getStatus(ref): Promise<EngineStatus> {
      const s = decode(ref);
      const b = await read(s);
      const pct = (x: unknown, lo: number) => Math.max(lo, Math.min(99, Number.isFinite(Number(x)) ? Math.floor(Number(x)) : lo));
      switch (b.status) {
        case "created": case "queued": return { status: "queued", percent: 0 };
        case "running": {
          const stage: Stage = (PROTOCOL as readonly string[]).includes(b.phase) ? b.phase : "individual_evaluation";
          return { status: stage, percent: pct(b.percent ?? b.progress, Math.round(((PROTOCOL as readonly Stage[]).indexOf(stage) / PROTOCOL.length) * 100)) };
        }
        case "succeeded": return { status: "complete", percent: 100 };
        default:
          if (usablePartial(b)) return { status: "complete", percent: 100 };
          return { status: "failed", percent: pct(b.percent, 0), error: b.status === "stopped" ? "Stopped at its limit without a usable answer" : "Engine run failed" };
      }
    },

    async getResults(ref): Promise<EngineOutput> {
      const s = decode(ref);
      const b = await read(s);
      if (b.status !== "succeeded" && !usablePartial(b)) throw new Error("The run hasn't finished yet");
      const u = b.usage ?? {};
      const result = mapIdeaTestAnswer(b.result, {
        inputs: s.i, allowedContacts: s.a, engineKey: "concordia",
        usage: { prompt: Math.max(0, Math.floor(Number(u.prompt_tokens) || 0)), completion: Math.max(0, Math.floor(Number(u.completion_tokens) || 0)) },
        durationMs: Math.max(0, now() - s.c),
        // Our dollar cost is priced by the shared research layer from tokens; the engine doesn't know it.
        costCents: 0,
      });
      // The transcript is checked against the protocol by the research module before anything is stored.
      return { result, transcript: transcriptOf(b.result, new Set(s.a)) };
    },

    async cancel(ref) {
      const s = decode(ref);
      const res = await call("POST", `/runs/${encodeURIComponent(s.r)}/cancel`, s);
      // Safe to repeat and after the end: gone (404) or already finished (409) both mean there is nothing to stop.
      if (!res.ok && res.status !== 404 && res.status !== 409) throw new Error(`Concordia service answered ${res.status}`);
    },
  };
}
