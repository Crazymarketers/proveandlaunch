import { describe, it, expect } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENGINE_FACTORIES } from "@/products/prove/research/engine";
import type { ResearchEngine } from "@/products/prove/research/contract";
import { checkTranscript } from "@/products/prove/research/protocol";
import { AdTestInputsSchema, AudienceSchema, validateResult } from "@/products/prove/research/types";
import { checkRecord, type CreativeEvidence } from "@/products/prove/research/media/analysis";
import { checkSuggestions } from "@/products/prove/research/brief/fields";
import { PART_BYTES } from "@/products/prove/research/media/formats";
import { setAdImageReaderForTests, setAdMediaReaderForTests } from "@/products/prove/research/adapters/tinytroupe";
import { testPlan } from "../helpers/research-plan";

/**
 * Seeing and listening, run for real (multimodal step 7): the media service with a real vision model (ACCEPT_VISION_MODEL)
 * and its own speech-to-text, then the Ad test judging a real video ad from what was seen and heard. The app's own
 * checks (checkRecord, checkSuggestions, validateResult, checkTranscript) are applied to every answer, as in production.
 *
 * Off unless MEDIA_ACCEPTANCE is "media" (the media service on 8106 with ClamAV) or "adtest" (TinyTroupe on 8101, using
 * the video record the media stage saved). engines/scripts/acceptance.sh media runs both stages, one service at a time.
 * Assets come from MEDIA_ACCEPTANCE_ASSETS (the script makes ad.mp4 and voice.m4a from the two test PNGs and a spoken line).
 */
const STAGE = process.env.MEDIA_ACCEPTANCE ?? "";
const OUT = process.env.ENGINE_ACCEPTANCE_OUT ?? join(__dirname, "..", "..", "reviews", "engine-acceptance");
const ASSETS = process.env.MEDIA_ACCEPTANCE_ASSETS ?? join(OUT, "media-assets");
const TOKEN = process.env.ENGINE_SERVICE_TOKEN ?? "";
const TENANT = "11111111-1111-4111-8111-111111111111";
const VIDEO_ID = "00000000-0000-4000-8000-0000000000b1";
const SPOKEN = /missed|call|booking|clinic/i;

type View = { status: string; result?: Record<string, unknown>; usage?: { total_tokens?: number } };

async function call<T>(base: string, method: string, path: string, body?: unknown, raw?: Uint8Array): Promise<T> {
  const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}`, accept: "application/json", "x-tenant-id": TENANT };
  if (raw) headers["content-type"] = "application/octet-stream"; else if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(`${base}${path}`, { method, headers, body: raw ? (raw as BodyInit) : body === undefined ? undefined : JSON.stringify(body) });
  if (!r.ok) throw new Error(`${method} ${path}: HTTP ${r.status} ${(await r.text()).slice(0, 300)}`);
  return (await r.json()) as T;
}

/** One media service run, exactly as the app drives it: create unstarted, send the file in 8 MB parts, start, poll. */
async function mediaRun(scenario: string, inputs: Record<string, unknown>, file?: Uint8Array): Promise<{ view: View; wallMs: number }> {
  const base = process.env.RESEARCH_MEDIA_URL ?? "http://127.0.0.1:8106";
  const started = Date.now();
  const { run_id } = await call<{ run_id: string }>(base, "POST", "/runs", { tenant_id: TENANT, scenario, start: !file, inputs, limits: { max_tokens: 40_000, max_seconds: 1800 } });
  if (file) {
    for (let n = 0, at = 0; at < file.length; n++, at += PART_BYTES) await call(base, "PUT", `/runs/${run_id}/media/parts/${n}`, undefined, file.subarray(at, at + PART_BYTES));
    await call(base, "POST", `/runs/${run_id}/start`, {});
  }
  for (;;) {
    const v = await call<View>(base, "GET", `/runs/${run_id}`);
    if (v.status !== "created" && v.status !== "running") return { view: v, wallMs: Date.now() - started };
    await new Promise((r) => setTimeout(r, 3000));
  }
}

const save = (name: string, data: unknown) => { mkdirSync(OUT, { recursive: true }); writeFileSync(join(OUT, name), JSON.stringify(data, null, 1)); };
const asset = (f: string) => new Uint8Array(readFileSync(join(ASSETS, f)));

describe.skipIf(STAGE !== "media")("media service, for real", () => {
  it("analyses a picture: what is on it is read by the vision model", async () => {
    const png = new Uint8Array(readFileSync(join(__dirname, "assets", "ad-lost-revenue.png")));
    const { view, wallMs } = await mediaRun("analyse", { kind: "image", mime: "image/png", bytes: png.length, quality: "standard" }, png);
    save("media-image.json", { wallMs, usage: view.usage, view });
    expect(view.status).toBe("succeeded");
    const rec = checkRecord(view.result, "image", "image/png");
    const seen = rec.frames.find((f) => f.seen)?.seen;
    expect(seen, "the vision model saw nothing").toBeTruthy();
    expect(seen!.textOnScreen.join(" ")).toMatch(/missed|booking|start free|\$99/i);
  });

  it("analyses a video ad: key frames seen, speech written out with times, sound measured, problems flagged", async () => {
    const mp4 = asset("ad.mp4");
    const { view, wallMs } = await mediaRun("analyse", { kind: "video", mime: "video/mp4", bytes: mp4.length, quality: "standard" }, mp4);
    save("media-video.json", { wallMs, usage: view.usage, view });
    expect(view.status).toBe("succeeded");
    const rec = checkRecord(view.result, "video", "video/mp4");
    expect(rec.durationSeconds).toBeGreaterThan(4);
    expect(rec.frames.length).toBeGreaterThanOrEqual(2);
    expect(rec.frames.some((f) => f.seen), "no frame was seen").toBe(true);
    expect(rec.transcript?.segments.map((s) => s.text).join(" ")).toMatch(SPOKEN);
    expect(rec.sound?.loudnessLufs).not.toBeNull();
    expect(rec.storyboard, "no storyboard picture for the Ad test").toBeTruthy();
    save("media-video-record.json", rec); // the adtest stage judges the ad from this
  });

  it("writes out a spoken brief answer with our own speech-to-text", async () => {
    const m4a = asset("voice.m4a");
    const { view, wallMs } = await mediaRun("transcribe", { kind: "audio", mime: "audio/mp4", bytes: m4a.length }, m4a);
    save("media-transcribe.json", { wallMs, view });
    expect(view.status).toBe("succeeded");
    expect(view.result?.status).toBe("ready");
    expect(String(view.result?.text)).toMatch(SPOKEN);
  });

  it("suggests a brief from a description, with sources the app accepts", async () => {
    const { view, wallMs } = await mediaRun("brief", {
      description: "We sell an AI receptionist that answers missed calls for independent dental clinics in Texas and books appointments into their calendar. $99 a month. We want to know which message gets clinic owners to sign up.",
      audience: "Owners and office managers of dental clinics", media: [], turns: [],
    });
    save("media-brief.json", { wallMs, usage: view.usage, view });
    expect(view.status).toBe("succeeded");
    expect(view.result?.status).toBe("ready");
    const s = checkSuggestions(view.result?.suggestions, new Set(["S1", "S2"]));
    expect(Object.keys(s).length, "too few fields survived the app's checks").toBeGreaterThanOrEqual(6);
  });
});

describe.skipIf(STAGE !== "adtest")("Ad test with a real video ad", () => {
  it("judges the video from what was seen and heard: audience scores, expert review and moments, all passing the app's checks", async () => {
    const recFile = join(OUT, "media-video-record.json");
    expect(existsSync(recFile), "run the media stage first").toBe(true);
    const rec = JSON.parse(readFileSync(recFile, "utf8")) as CreativeEvidence;
    setAdMediaReaderForTests(async () => rec);
    setAdImageReaderForTests(async () => ({ bytes: new Uint8Array(readFileSync(join(__dirname, "assets", "ad-calm-desk.png"))), mime: "image/png" }));
    const inputs = AdTestInputsSchema.parse({
      goal: "sign_ups", personaCount: 10,
      ads: [
        { id: "v1", name: "Missed calls video", format: "video", mediaAssetId: VIDEO_ID },
        { id: "a1", name: "Calm desk", format: "image", imageAssetId: "00000000-0000-4000-8000-0000000000a1", headline: "Never miss a patient call" },
      ],
    });
    const audience = AudienceSchema.parse({ description: "Owners and managers of independent dental clinics in Texas", industries: ["Dental"], jobTitles: ["Practice owner"], locations: ["Texas"] });
    const plan = testPlan({ tenantId: TENANT, modelType: "ad_test", inputs, brief: "An AI receptionist for dental clinics, $99 a month.", audience, personas: 10, maxTokens: 2_000_000 });
    const engine: ResearchEngine = ENGINE_FACTORIES.tinytroupe({ url: process.env.RESEARCH_TINYTROUPE_URL ?? "http://127.0.0.1:8101", token: TOKEN, llm: async () => null });
    const started = Date.now();
    const id = await engine.createExperiment(plan);
    const ref = { tenantId: TENANT, experimentId: id };
    await engine.run(ref);
    let status = "";
    for (;;) { status = (await engine.getStatus(ref)).status; if (status === "complete" || status === "failed") break; await new Promise((r) => setTimeout(r, 5000)); }
    expect(status, "the run failed (see tinytroupe-service.log)").toBe("complete");
    const out = await engine.getResults(ref);
    const v = validateResult(out.result);
    const t = checkTranscript(out.transcript, { personaKeys: plan.focusGroup.personas.map((p) => p.key), rounds: 1 });
    const video = out.result.adTest?.ads.find((a) => a.adId === "v1");
    save("tinytroupe-ad_test-video.json", { wallMs: Date.now() - started, outcome: v.ok && t.ok ? "passed" : "checks_failed", schemaIssues: v.ok ? [] : v.issues, protocolIssues: t.ok ? [] : t.issues, video, result: out.result });
    expect(v.ok ? [] : v.issues).toEqual([]);
    expect(t.ok ? [] : t.issues).toEqual([]);
    expect(video?.critique, "no expert review for the video").toBeTruthy();
    expect(video?.media, "no moments for the video").toBeTruthy();
  });
});
