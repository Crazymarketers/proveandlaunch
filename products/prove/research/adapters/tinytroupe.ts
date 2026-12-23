/**
 * HTTP adapter for the TinyTroupe engine service (engines/tinytroupe), Ad test only. Speaks the engines contract:
 * POST /runs (start: false), PUT /runs/{id}/assets/{n} once per image or video storyboard, POST /runs/{id}/start, GET /runs/{id},
 * POST /runs/{id}/cancel. Every /runs/{id} call names the business (X-Tenant-Id); the service answers 404 otherwise.
 *
 * Config (server only): RESEARCH_TINYTROUPE_URL, ENGINE_SERVICE_TOKEN, RESEARCH_LLM_CENTS_PER_MTOK (our cost per
 * million tokens, for the super admin console). Read when used, so tests and deploys can set them late.
 *
 * Like the mock, the adapter keeps no state between calls: the engine id it returns carries the engine's run id and
 * the few facts the result mapping needs (ad ids and names, goal, audience filters), never shown to anyone.
 */
import { runLlm } from "./llm";
import { EngineNotFound, type EngineOptions, type EngineOutput, type EngineRef, type EngineStatus, type ResearchEngine } from "../contract";
import { guardAdInputs } from "../ad-guard";
import { cleanText, neutralize } from "@/shared/security/prompt-guard";
import { isAdTestInputs, type AdFormat, type AdGoal, type ResearchResultInput, type RunPlan, type Stage, type TranscriptInput } from "../types";
import { mapAdResult } from "./tinytroupe-map";
import { engineMediaFacts, videoPicture } from "../media/facts";
import type { CreativeEvidence } from "../media/analysis";

/** The upstream commit the TinyTroupe service is pinned to. */
export const TINYTROUPE_COMMIT = "a6244b3";
const TIMEOUT_MS = 10_000;
/** Order of the protocol stages, for progress when the engine doesn't report a percent. */
const PHASES: readonly Stage[] = ["individual_evaluation", "group_discussion", "adversarial_review", "interviews", "synthesising"];

type ImageReader = (tenantId: string, assetId: string) => Promise<{ bytes: Uint8Array; mime: string } | null>;
let imageReaderOverride: ImageReader | null = null;
/** Tests only: where the adapter reads ad images from (null puts the real store back). */
export function setAdImageReaderForTests(r: ImageReader | null) { imageReaderOverride = r; }

/** Reads what was seen and heard in a video or sound file; null while it is still being checked or when it was refused. */
type MediaReader = (tenantId: string, assetId: string) => Promise<CreativeEvidence | null>;
let mediaReaderOverride: MediaReader | null = null;
/** Tests only: where the adapter reads video and audio evidence from (null puts the real store back). */
export function setAdMediaReaderForTests(r: MediaReader | null) { mediaReaderOverride = r; }

async function defaultMedia(tenantId: string, assetId: string) {
  const [{ withSystem }, { evidenceForEngine }] = await Promise.all([import("@/shared/db/tenant"), import("../media/analysis")]);
  return withSystem(tenantId, (q) => evidenceForEngine(q, tenantId, assetId));
}

async function defaultImages(tenantId: string, assetId: string) {
  // Loaded lazily: the store needs the database and the research module's own table, inside the business's context.
  const [{ withSystem }, { readAdImage }] = await Promise.all([import("@/shared/db/tenant"), import("../ad-images")]);
  return withSystem(tenantId, (q) => readAdImage(q, tenantId, assetId));
}

type State = {
  v: 1; t: string; r: string; g: AdGoal; pc: number; rd: number;
  ads: { id: string; name: string; format?: AdFormat; headline?: string; body?: string; cta?: string; offer?: string; script?: string }[];
  a: { i: string[]; z: string[]; l: string[]; j: string[] };
};
const encode = (s: State) => "tt_" + Buffer.from(JSON.stringify(s)).toString("base64url");
function decode(ref: EngineRef): State {
  if (!ref.experimentId.startsWith("tt_")) throw new EngineNotFound();
  let s: State;
  try { s = JSON.parse(Buffer.from(ref.experimentId.slice(3), "base64url").toString("utf8")); } catch { throw new EngineNotFound(); }
  if (s?.v !== 1 || s.t !== ref.tenantId || typeof s.r !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(s.r)) throw new EngineNotFound();
  return s;
}

/** The Ad test engine isn't configured or can't be reached. */
export class EngineUnavailable extends Error {}

const text = (x: string | null | undefined, max: number) => (x ? neutralize(cleanText(x, max)).text : "");
const opt = (x: string | null | undefined, max: number) => text(x, max) || null;
const list = (xs: string[] | undefined, max: number) => (xs ?? []).slice(0, 8).map((x) => text(x, max)).filter(Boolean);

/** The engine's transcript, trimmed to the shape the protocol check reads. Anything malformed is left for that check to refuse. */
function transcriptOf(result: unknown): TranscriptInput {
  const t = (result as { transcript?: { stages?: unknown } } | null)?.transcript;
  if (!t || !Array.isArray(t.stages)) return { stages: [] } as unknown as TranscriptInput;
  return {
    stages: t.stages.slice(0, 10).map((st: { stage?: unknown; entries?: unknown }) => ({
      stage: st?.stage as TranscriptInput["stages"][number]["stage"],
      entries: (Array.isArray(st?.entries) ? st.entries : []).slice(0, 2000).map((e: { speaker?: unknown; round?: unknown; text?: unknown; cites?: unknown }) => ({
        speaker: String(e?.speaker ?? ""),
        ...(typeof e?.round === "number" ? { round: e.round } : {}),
        text: String(e?.text ?? "").slice(0, 2000),
        cites: Array.isArray(e?.cites) ? e.cites.slice(0, 10).map(String) : [],
      })),
    })),
  };
}

type RunView = {
  status: "created" | "queued" | "running" | "succeeded" | "failed" | "stopped" | "cancelled";
  phase?: string | null; progress?: number; partial?: boolean; result?: unknown; duration_ms?: number;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
};

/**
 * The Ad test engine adapter (TinyTroupe service over HTTP). Images are read from storage and sent with the request.
 */
export function tinytroupeEngine(o: EngineOptions & { fetch?: typeof fetch; baseUrl?: string; token?: string; images?: ImageReader; media?: MediaReader } = {}): ResearchEngine {
  const cfg = () => {
    const base = (o.baseUrl ?? o.url ?? process.env.RESEARCH_TINYTROUPE_URL ?? "").replace(/\/+$/, "");
    const token = o.token ?? process.env.ENGINE_SERVICE_TOKEN ?? "";
    if (!base || !token) throw new EngineUnavailable("The TinyTroupe engine service is not configured");
    return { base, token };
  };
  const doFetch = (url: string, init: RequestInit) => (o.fetch ?? fetch)(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual" });

  async function call(method: string, path: string, tenantId: string | null, body?: unknown, raw?: { bytes: Uint8Array; type: string }): Promise<Response> {
    const { base, token } = cfg();
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (tenantId) headers["x-tenant-id"] = tenantId;
    if (body !== undefined) headers["content-type"] = "application/json";
    if (raw) headers["content-type"] = raw.type;
    const res = await doFetch(base + path, { method, headers, body: raw ? (raw.bytes as unknown as BodyInit) : body !== undefined ? JSON.stringify(body) : undefined });
    if (res.status === 404) throw new EngineNotFound();
    return res;
  }
  const fail = async (res: Response, what: string) => { throw new Error(`Engine ${what} failed with HTTP ${res.status}`); };

  async function view(ref: EngineRef): Promise<{ s: State; v: RunView }> {
    const s = decode(ref);
    const res = await call("GET", `/runs/${encodeURIComponent(s.r)}`, ref.tenantId);
    if (!res.ok) await fail(res, "status");
    return { s, v: (await res.json()) as RunView };
  }

  const usable = (s: State, v: RunView) => {
    if (v.status === "succeeded") return true;
    if (v.status !== "stopped" || !v.partial || !v.result) return false;
    try { toResult(s, v); return true; } catch { return false; }
  };
  const toResult = (s: State, v: RunView): ResearchResultInput => mapAdResult(v.result, {
    goal: s.g, ads: s.ads, audience: { industries: s.a.i, companySizes: s.a.z, locations: s.a.l, jobTitles: s.a.j },
    personaCount: s.pc, rounds: s.rd, partial: v.status !== "succeeded",
    usage: { prompt: Math.max(0, Math.round(v.usage?.prompt_tokens ?? 0)), completion: Math.max(0, Math.round(v.usage?.completion_tokens ?? 0)) },
    durationMs: Math.max(0, Math.round(v.duration_ms ?? 0)), engineCommit: TINYTROUPE_COMMIT,
    llmModel: typeof (v.result as { llm_model?: unknown })?.llm_model === "string" ? String((v.result as { llm_model: string }).llm_model).slice(0, 80) || "unknown" : "unknown",
    centsPerMillionTokens: Math.max(0, Number(process.env.RESEARCH_LLM_CENTS_PER_MTOK ?? 0) || 0),
  });

  return {
    key: "tinytroupe",
    modelTypes: ["ad_test"] as const,

    async createExperiment(plan: RunPlan) {
      const { tenantId, modelType, brief, audience, inputs } = plan;
      if (modelType !== "ad_test" || !isAdTestInputs(inputs)) throw new Error("This engine only runs Ad tests");
      if (!(plan.limits.maxTokens > 0)) throw new Error("No token cap for this run");
      const g = guardAdInputs(inputs).inputs;
      // Persona fields and evidence snippets are text from outside (people and web pages): cleaned like ad copy.
      const personas = plan.focusGroup.personas.map((p) => ({
        key: p.key, segment: text(p.segment, 120) || "All buyers", label: text(p.label, 120) || p.key, role: text(p.role, 120) || "Buyer",
        demographics: { age_band: opt(p.demographics.ageBand, 40), location: opt(p.demographics.location, 120), company_size: opt(p.demographics.companySize, 40), industry: opt(p.demographics.industry, 120) },
        income: opt(p.income, 80), needs: list(p.needs, 200), habits: list(p.habits, 200), objections: list(p.objections, 200), evidence_refs: p.evidenceRefs.slice(0, 20),
      }));
      // Video and audio ads: what was seen and heard is read first, so a run never starts with a file still being
      // checked. Only the facts and the storyboard picture are kept; the evidence record itself is dropped here.
      const readMedia = o.media ?? mediaReaderOverride ?? defaultMedia;
      const seen = new Map<string, { facts: ReturnType<typeof engineMediaFacts>; picture: Uint8Array | null }>();
      for (const a of g.ads) {
        if (!a.mediaAssetId || seen.has(a.mediaAssetId)) continue;
        const ev = await readMedia(tenantId, a.mediaAssetId);
        if (!ev || ev.kind !== a.format) throw new Error("A video or sound file is still being checked, or was refused");
        const picture = ev.kind === "video" ? videoPicture(ev) : null;
        if (ev.kind === "video" && !picture) throw new Error("A video has no picture to show");
        seen.set(a.mediaAssetId, { facts: engineMediaFacts(ev), picture });
      }
      // Pictures (image ads, video storyboards) are sent as numbered assets, never inline; our asset ids stay on our side.
      let n = 0;
      const assets: ({ n: number; assetId: string } | { n: number; jpeg: Uint8Array })[] = [];
      const ads = g.ads.map(({ imageAssetId, mediaAssetId, ...a }) => {
        if (mediaAssetId) {
          const m = seen.get(mediaAssetId)!;
          if (!m.picture) return { ...a, media: m.facts };
          assets.push({ n, jpeg: m.picture });
          return { ...a, asset: n++, media: m.facts };
        }
        if (!imageAssetId) return a;
        assets.push({ n, assetId: imageAssetId });
        return { ...a, asset: n++ };
      });
      const payload = {
        tenant_id: tenantId, scenario: "ad_test", start: false,
        inputs: {
          brief: neutralize(cleanText(brief, 4000)).text,
          audience: { description: audience.description, industries: audience.industries, company_sizes: audience.companySizes, locations: audience.locations, job_titles: audience.jobTitles },
          goal: g.goal, ads, brand: g.brand ?? null, competitors: g.competitorNotes, segments: g.segments,
          // The approved focus group, exactly as frozen at approval. Persona keys only, never our ids.
          persona_count: personas.length, group_size: g.groupSize, rounds: plan.protocol.rounds, personas,
          interviews: plan.protocol.interviews, questions: g.questions,
          evidence: plan.evidence.slice(0, 60).map((x) => ({ ref: x.ref, title: text(x.title, 300) || x.ref, snippet: text(x.snippet, 1200), kind: x.kind, published_at: x.publishedAt })),
        },
        // The engine stops at the estimate the business accepted, so a run never costs more than that.
        limits: { max_tokens: plan.limits.maxTokens, max_seconds: 2 * 3600 },
        ...(await runLlm(o)),
      };
      const res = await call("POST", "/runs", null, payload);
      if (res.status !== 202 && res.status !== 201 && res.status !== 200) await fail(res, "create");
      const runId = String(((await res.json()) as { run_id?: unknown }).run_id ?? "");
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(runId)) throw new Error("Engine returned an unusable run id");
      const read = o.images ?? imageReaderOverride ?? defaultImages;
      for (const a of assets) {
        // One image at a time, so a 20-image test never holds more than one image in memory.
        const img = "jpeg" in a ? { bytes: a.jpeg, mime: "image/jpeg" } : await read(tenantId, a.assetId);
        if (!img) throw new Error("An ad image is missing");
        const put = await call("PUT", `/runs/${encodeURIComponent(runId)}/assets/${a.n}`, tenantId, undefined, { bytes: img.bytes, type: img.mime });
        if (put.status !== 201 && put.status !== 200) await fail(put, "asset upload");
      }
      return encode({
        v: 1, t: tenantId, r: runId, g: g.goal, pc: payload.inputs.persona_count, rd: plan.protocol.rounds,
        ads: inputs.ads.map((a) => ({ id: a.id, name: a.name, format: a.format, headline: a.headline, body: a.body, cta: a.cta, offer: a.offer, script: a.script ? a.script.slice(0, 600) : undefined })),
        a: { i: audience.industries, z: audience.companySizes, l: audience.locations, j: audience.jobTitles },
      });
    },

    async run(ref) {
      const s = decode(ref);
      const res = await call("POST", `/runs/${encodeURIComponent(s.r)}/start`, ref.tenantId, {});
      // 409: already started (a retried job). 429: the engine is busy; throw so the job tries again later.
      if (res.status === 409) return;
      if (res.status !== 202 && res.status !== 200) await fail(res, "start");
    },

    async getStatus(ref): Promise<EngineStatus> {
      const { s, v } = await view(ref);
      if (v.status === "created" || v.status === "queued") return { status: "queued", percent: 0 };
      if (v.status === "running") {
        const stage = PHASES.includes(v.phase as Stage) ? (v.phase as Stage) : "individual_evaluation";
        const fromPhase = Math.floor((PHASES.indexOf(stage) / PHASES.length) * 100);
        const percent = typeof v.progress === "number" ? Math.max(fromPhase, Math.min(99, Math.round(v.progress))) : fromPhase;
        return { status: stage, percent: Math.min(99, percent) };
      }
      if (usable(s, v)) return { status: "complete", percent: 100 };
      return { status: "failed", percent: 0, error: `engine run ${v.status}` };
    },

    async getResults(ref): Promise<EngineOutput> {
      const { s, v } = await view(ref);
      if (!usable(s, v)) throw new Error("The run hasn't finished with a result");
      // The transcript is checked against the protocol by the research module before anything is stored.
      return { result: toResult(s, v), transcript: transcriptOf(v.result) };
    },

    async cancel(ref) {
      const s = decode(ref);
      try {
        const res = await call("POST", `/runs/${encodeURIComponent(s.r)}/cancel`, ref.tenantId, {});
        if (!res.ok) await fail(res, "cancel");
      } catch (e) { if (!(e instanceof EngineNotFound)) throw e; }
    },
  };
}
