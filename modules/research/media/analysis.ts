import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import type { Queryable } from "@/shared/db/client";
import { SYSTEM_USER_ID, withPlatform, withSystem } from "@/shared/db/tenant";
import { decryptForTenant, encryptForTenant } from "@/shared/security/crypto";
import { engineUrlOk } from "../adapters/http";
import { runLlm } from "../adapters/llm";
import type { EngineOptions } from "../contract";
import { ok, refuse, tx, type Result } from "../tx";
import { readMediaParts } from "./store";

/**
 * Sends finished uploads to the media service and keeps what comes back (the creative evidence record).
 *
 * A scheduled job, never a person's request: `runMediaJobs` claims files waiting in `uploaded` or `checking`, creates an
 * unstarted run on the media service (scenario "analyse"), streams the file's parts to it one at a time, starts it,
 * then polls on later ticks. A finished record is checked here (the service is outside our trust boundary: markup
 * stripped, lengths capped, pictures must really be JPEGs, links dropped), encrypted with the business's key and stored
 * in research.creative_evidence. A refused file gets our own message for its reason code; the service's words are never
 * shown. Busy services are retried a minute later without counting as a failure; real failures back off and the file
 * is refused after five.
 *
 * Businesses see the record without any provider or model name (mediaEvidenceFor); research adapters get the full
 * checked record through evidenceForEngine, still inside the business's own context.
 */

const URL_ENV = "RESEARCH_MEDIA_URL";
const TIMEOUT_MS = 30_000;
const POLL_SECONDS = 15;
const MAX_ATTEMPTS = 5;
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID = RUN_ID;

/** Our own words for each reason the media service may refuse a file. */
const REFUSALS: Record<string, string> = {
  virus: "This file was flagged by our virus scan and has not been used.",
  length: "This file is longer than we accept (videos up to 3 minutes, sound up to 5).",
  type: "This file isn’t the type it claims to be, or has no picture or sound where we expected one.",
  size: "The file arrived damaged. Upload it again.",
  missing: "The file arrived damaged. Upload it again.",
  unreadable: "This file couldn’t be read. It may be damaged, too large, or use a codec we don’t accept. Export it as H.264 MP4, JPEG or MP3 and upload it again.",
};
const GAVE_UP = "We couldn’t analyse this file after several tries. Upload it again, or try a shorter or smaller version.";

let override: EngineOptions | null = null;
/** Tests only: the media service's fetch, URL, token and model (null puts the environment back). */
export function setMediaServiceForTests(o: EngineOptions | null) { override = o; }

function conf() {
  const o = override ?? {};
  const baseUrl = (o.url ?? process.env[URL_ENV] ?? "").replace(/\/+$/, "");
  const token = o.token ?? process.env.ENGINE_SERVICE_TOKEN ?? "";
  return engineUrlOk(baseUrl) && token.length >= 32 ? { baseUrl, token, f: o.fetch ?? fetch, o } : null;
}

class Busy extends Error {}
class Gone extends Error {}

async function call<T>(c: NonNullable<ReturnType<typeof conf>>, method: "GET" | "POST" | "PUT", path: string, tenantId: string | null, body?: unknown, raw?: Uint8Array): Promise<T> {
  const headers: Record<string, string> = { authorization: `Bearer ${c.token}`, accept: "application/json" };
  if (tenantId) headers["x-tenant-id"] = tenantId;
  if (body !== undefined) headers["content-type"] = "application/json";
  if (raw) headers["content-type"] = "application/octet-stream";
  const res = await c.f(`${c.baseUrl}${path}`, { method, headers, body: raw ? (raw as BodyInit) : body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" });
  if (res.status === 429) throw new Busy();
  if (res.status === 404) throw new Gone();
  if (!res.ok) throw new Error(`Media service answered HTTP ${res.status}`);
  const text = await res.text();
  try { return (text ? JSON.parse(text) : {}) as T; } catch { throw new Error("Media service answered with something that isn't JSON"); }
}

// ---------- the record, checked ----------

const clean = (max: number) => z.string().transform((s) => s.replace(/<[^>]*>/g, "").replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max));
const words = (n: number, max: number) => z.array(z.unknown()).catch([]).transform((xs) => xs.flatMap((x) => (typeof x === "string" ? [clean(max).parse(x)] : [])).filter(Boolean).slice(0, n));
const num = (lo: number, hi: number) => z.number().finite().min(lo).max(hi);
const optNum = (lo: number, hi: number) => num(lo, hi).nullish().catch(null).transform((v) => v ?? null);
const jpeg = z.string().nullish().catch(null).transform((v) => (typeof v === "string" && v.length <= 400_000 && /^\/9j\/[A-Za-z0-9+/=]*$/.test(v) ? v : null));

const Seen = z.object({
  textOnScreen: words(12, 200), people: clean(200).catch(""), objects: words(12, 120), productVisible: z.boolean().catch(false), brandVisible: z.boolean().catch(false),
  ctaVisible: z.boolean().catch(false), priceOrOffer: words(6, 120), phoneLegibility: z.enum(["good", "fair", "poor"]).catch("fair"), interpreted: words(6, 200),
  missing: z.boolean().optional().catch(undefined),
});
const seenOf = (s: Record<string, unknown> | undefined) => (s ? Seen.parse({
  textOnScreen: s.text_on_screen, people: s.people ?? "", objects: s.objects, productVisible: s.product_visible, brandVisible: s.brand_visible, ctaVisible: s.cta_visible,
  priceOrOffer: s.price_or_offer, phoneLegibility: s.phone_legibility, interpreted: s.interpreted, missing: s.missing,
}) : null);

const Flag = z.object({
  code: z.string().regex(/^[a-z_]{2,40}$/), severity: z.enum(["high", "medium", "low"]), from: num(0, 600), to: num(0, 600), range: clean(20), message: clean(300),
  frames: z.array(z.number().int().min(0).max(200)).max(50).catch([]), lines: z.array(z.number().int().min(0).max(400)).max(50).catch([]),
});

/** The creative evidence record as the app keeps it, after checking. */
export type CreativeEvidence = {
  kind: "image" | "video" | "audio"; mime: string; durationSeconds: number | null; width: number | null; height: number | null; aspect: string | null;
  fps: number | null; hasAudio: boolean | null; sceneCuts: number[];
  frames: { t: number; why: string; jpeg: string | null; seen: z.output<typeof Seen> | null }[];
  storyboard: string | null; composition: string; couldNotRead: string[];
  transcript: { language: string | null; languageConfidence: number | null; segments: { from: number; to: number; text: string; confidence: number }[] } | null;
  sound: { seconds: number | null; loudnessLufs: number | null; truePeakDbfs: number | null; clippedShare: number | null; silences: { from: number; to: number }[]; speechShare: number | null; wordsPerMinute: number | null } | null;
  flags: z.output<typeof Flag>[]; limitations: string[]; coverage: "complete" | "partial";
  /** Internal: scanner, transcriber and vision model names. Never shown to a business. */
  analysedBy: { scanner: string; transcriber: string; visionModel: string | null; observeMode: string | null; framesMax: number | null };
};

/** Checks and reshapes the media service's record. Throws when it doesn't fit at all. */
export function checkRecord(raw: unknown, kind: CreativeEvidence["kind"], mime: string): CreativeEvidence {
  const r = z.object({ status: z.literal("ready") }).passthrough().parse(raw) as Record<string, unknown>;
  const arr = (v: unknown) => (Array.isArray(v) ? v : []);
  const t = r.transcript as Record<string, unknown> | null | undefined;
  const s = r.sound as Record<string, unknown> | null | undefined;
  const a = (r.analysed_by ?? {}) as Record<string, unknown>;
  return {
    kind, mime,
    durationSeconds: optNum(0, 600).parse(r.duration_seconds), width: optNum(1, 20000).parse(r.width), height: optNum(1, 20000).parse(r.height),
    aspect: z.enum(["vertical", "square", "landscape"]).nullish().catch(null).parse(r.aspect) ?? null, fps: optNum(0, 1000).parse(r.fps),
    hasAudio: typeof r.has_audio === "boolean" ? r.has_audio : null,
    sceneCuts: arr(r.scene_cuts).filter((x): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 600).slice(0, 200),
    frames: arr(r.frames).slice(0, 40).map((f) => {
      const x = f as Record<string, unknown>;
      return { t: num(0, 600).catch(0).parse(x.t), why: z.enum(["hook", "cut", "end", "fill", "frame"]).catch("frame").parse(x.why), jpeg: jpeg.parse(x.jpeg), seen: seenOf(x.seen as Record<string, unknown> | undefined) };
    }),
    storyboard: jpeg.parse(r.storyboard), composition: clean(600).catch("").parse(r.composition ?? ""), couldNotRead: words(10, 200).parse(r.could_not_read),
    transcript: t ? {
      language: z.string().regex(/^[a-z]{2,3}$/).nullish().catch(null).parse(t.language) ?? null, languageConfidence: optNum(0, 1).parse(t.language_confidence),
      segments: arr(t.segments).slice(0, 400).flatMap((x) => {
        const g = x as Record<string, unknown>;
        const p = z.object({ from: num(0, 600), to: num(0, 600), text: clean(500), confidence: num(0, 1).catch(0) }).safeParse(g);
        return p.success && p.data.text ? [p.data] : [];
      }),
    } : null,
    sound: s ? {
      seconds: optNum(0, 600).parse(s.seconds), loudnessLufs: optNum(-120, 10).parse(s.loudness_lufs), truePeakDbfs: optNum(-120, 30).parse(s.true_peak_dbfs),
      clippedShare: optNum(0, 1).parse(s.clipped_share), speechShare: optNum(0, 1).parse(s.speech_share), wordsPerMinute: optNum(0, 1000).parse(s.words_per_minute),
      silences: arr(s.silences).slice(0, 200).flatMap((x) => { const p = z.object({ from: num(0, 600), to: num(0, 600) }).safeParse(x); return p.success ? [p.data] : []; }),
    } : null,
    flags: arr(r.flags).slice(0, 40).flatMap((x) => { const p = Flag.safeParse(x); return p.success ? [p.data] : []; }),
    limitations: words(10, 300).parse(r.limitations), coverage: r.coverage === "complete" ? "complete" : "partial",
    analysedBy: { scanner: clean(40).catch("").parse(a.scanner ?? ""), transcriber: clean(40).catch("").parse(a.transcriber ?? ""),
      visionModel: typeof a.vision_model === "string" ? clean(80).parse(a.vision_model) : null, observeMode: typeof a.observe_mode === "string" ? clean(20).parse(a.observe_mode) : null,
      framesMax: optNum(0, 200).parse(a.frames_max) },
  };
}

// ---------- the job ----------

type Due = { id: string; tenant_id: string; status: "uploaded" | "checking"; engine_run_id: string | null; attempts: number; kind: CreativeEvidence["kind"]; mime: string; bytes: string };
type View = { status?: string; result?: unknown; usage?: { total_tokens?: number } };

const later = (q: Queryable, id: string, seconds: number, set = "") =>
  q.query(`update research.media_assets set next_check_at = now() + make_interval(secs => $2)${set} where id = $1`, [id, seconds]);

async function fail(tenantId: string, a: Due): Promise<"refused" | "retry"> {
  return withSystem(tenantId, async (q) => {
    const attempts = a.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) {
      await q.query("update research.media_assets set status = 'refused', refusal = $2, engine_run_id = null, attempts = $3 where id = $1", [a.id, GAVE_UP, attempts]);
      return "refused" as const;
    }
    await later(q, a.id, Math.min(3600, 60 * 2 ** attempts), `, status = 'uploaded', engine_run_id = null, attempts = ${attempts}`);
    return "retry" as const;
  });
}

async function start(c: NonNullable<ReturnType<typeof conf>>, a: Due): Promise<void> {
  const created = await call<{ run_id?: unknown }>(c, "POST", "/runs", null, {
    tenant_id: a.tenant_id, scenario: "analyse", start: false,
    inputs: { kind: a.kind, mime: a.mime, bytes: Number(a.bytes), quality: "standard" },
    limits: { max_tokens: 40_000, max_seconds: 1800 },
    ...(await runLlm(c.o)),
  });
  const runId = created.run_id;
  if (typeof runId !== "string" || !RUN_ID.test(runId)) throw new Error("The media service didn't return a run id");
  await withSystem(a.tenant_id, async (q) => {
    let n = 0;
    for await (const part of readMediaParts(q, a.tenant_id, a.id)) await call(c, "PUT", `/runs/${runId}/media/parts/${n++}`, a.tenant_id, undefined, part);
  });
  await call(c, "POST", `/runs/${runId}/start`, a.tenant_id, {});
  await withSystem(a.tenant_id, (q) => later(q, a.id, POLL_SECONDS, `, status = 'checking', engine_run_id = '${runId}'`));
}

async function poll(c: NonNullable<ReturnType<typeof conf>>, a: Due): Promise<"finished" | "refused" | "waiting" | "failed"> {
  const v = await call<View>(c, "GET", `/runs/${a.engine_run_id}`, a.tenant_id);
  if (v.status === "created" || v.status === "running") {
    await withSystem(a.tenant_id, (q) => later(q, a.id, POLL_SECONDS));
    return "waiting";
  }
  if (v.status !== "succeeded") return "failed";
  const result = (v.result ?? {}) as { status?: string; reason?: string };
  const tokens = Math.max(0, Math.min(2_000_000_000, Math.round(Number(v.usage?.total_tokens) || 0)));
  if (result.status === "refused") {
    const msg = REFUSALS[String(result.reason)] ?? REFUSALS.unreadable;
    await withSystem(a.tenant_id, (q) => q.query("update research.media_assets set status = 'refused', refusal = $2, engine_run_id = null where id = $1", [a.id, msg]));
    return "refused";
  }
  let rec: CreativeEvidence;
  try { rec = checkRecord(result, a.kind, a.mime); } catch { return "failed"; }
  await withSystem(a.tenant_id, async (q) => {
    await q.query(`insert into research.creative_evidence(asset_id, tenant_id, record_ciphertext, duration_ms, width, height, frames, coverage, analysed_by, flags, tokens)
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      on conflict (asset_id) do update set record_ciphertext = excluded.record_ciphertext, duration_ms = excluded.duration_ms, width = excluded.width, height = excluded.height,
        frames = excluded.frames, coverage = excluded.coverage, analysed_by = excluded.analysed_by, flags = excluded.flags, tokens = excluded.tokens`,
    [a.id, a.tenant_id, encryptForTenant(JSON.stringify(rec), a.tenant_id, `${a.id}:creative-evidence`),
      rec.durationSeconds === null ? null : Math.round(rec.durationSeconds * 1000), rec.width, rec.height, rec.frames.length, rec.coverage,
      JSON.stringify(rec.analysedBy), rec.flags.length, tokens]);
    await q.query("update research.media_assets set status = 'ready', engine_run_id = null where id = $1", [a.id]);
  });
  return "finished";
}

/**
 * Scheduled (see /api/jobs/run): moves up to `limit` files along. Returns counts; files keep waiting while the media
 * service isn't configured.
 */
export async function runMediaJobs(limit = 5): Promise<{ started: number; finished: number; refused: number; waiting: number }> {
  const c = conf();
  const out = { started: 0, finished: 0, refused: 0, waiting: 0 };
  if (!c) {
    out.waiting = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => (await q.query<{ n: number }>("select count(*)::int n from research.media_assets where status in ('uploaded','checking')")).rows[0].n);
    return out;
  }
  // Claim: push each file's next check ten minutes out, so a second tick running at the same time leaves it alone.
  const due = await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => (await q.query<Due>(
    `update research.media_assets m set next_check_at = now() + interval '10 minutes'
     where m.id in (select id from research.media_assets where status in ('uploaded','checking') and next_check_at <= now() order by next_check_at limit $1 for update skip locked)
     returning m.id, m.tenant_id, m.status, m.engine_run_id, m.attempts, m.kind, m.mime, m.bytes`, [limit])).rows);
  for (const a of due) {
    try {
      if (a.status === "uploaded") { await start(c, a); out.started++; continue; }
      const r = await poll(c, a);
      if (r === "failed") { if ((await fail(a.tenant_id, a)) === "refused") out.refused++; continue; }
      out[r]++;
    } catch (e) {
      if (e instanceof Busy) { await withSystem(a.tenant_id, (q) => later(q, a.id, 60)); out.waiting++; continue; }
      if ((await fail(a.tenant_id, a)) === "refused") out.refused++;
      console.error(JSON.stringify({ level: "error", msg: "media analysis step failed", asset: a.id, error: e instanceof Gone ? "run not found" : (e as Error).message.slice(0, 200) }));
    }
  }
  return out;
}

// ---------- reading ----------

async function load(q: Queryable, tenantId: string, assetId: string): Promise<{ status: string; refusal: string | null; rec: CreativeEvidence | null } | null> {
  if (!UUID.test(assetId)) return null;
  const r = (await q.query<{ status: string; refusal: string | null; record_ciphertext: string | null }>(
    `select a.status, a.refusal, e.record_ciphertext from research.media_assets a left join research.creative_evidence e on e.asset_id = a.id and e.tenant_id = a.tenant_id
     where a.tenant_id = $1 and a.id = $2`, [tenantId, assetId])).rows[0];
  if (!r) return null;
  return { status: r.status, refusal: r.refusal, rec: r.record_ciphertext ? JSON.parse(decryptForTenant(r.record_ciphertext, tenantId, `${assetId}:creative-evidence`)) as CreativeEvidence : null };
}

/** The full checked record for a research adapter, inside the business's own context. Null if not ready or not theirs. */
export async function evidenceForEngine(q: Queryable, tenantId: string, assetId: string): Promise<CreativeEvidence | null> {
  const r = await load(q, tenantId, assetId);
  return r && r.status === "ready" ? r.rec : null;
}

/** What the business sees: the record without scanner, transcriber or model names. */
export type BusinessEvidence = Omit<CreativeEvidence, "analysedBy"> & { analysedBy: { observeMode: string | null; framesMax: number | null } };

/** "What we saw and heard" for one file: owners and marketing in the file's own business. */
export function mediaEvidenceFor(actor: Actor, assetId: string): Promise<Result<BusinessEvidence>> {
  return tx(actor, async (c) => {
    const r = await load(c.q, c.tenantId, String(assetId));
    if (!r) refuse("That file isn’t available. Upload it again.");
    if (r!.status === "refused") refuse(r!.refusal ?? REFUSALS.unreadable);
    if (r!.status !== "ready" || !r!.rec) refuse("This file is still being checked. It usually takes a minute or two.");
    const { analysedBy, ...rest } = r!.rec!;
    return ok({ ...rest, analysedBy: { observeMode: analysedBy.observeMode, framesMax: analysedBy.framesMax } });
  });
}
