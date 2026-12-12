import { cleanText, neutralize } from "@/shared/security/prompt-guard";
import type { CreativeEvidence } from "./analysis";

/**
 * What was seen and heard in an uploaded file, shaped for a research engine (snake_case, matching the engines'
 * `Media` input, e.g. engines/tinytroupe/service/scenarios/ad_test/inputs.py).
 *
 * Every piece of text here came out of the business's file (speech, words on screen, what a vision model read into
 * a picture), so it is treated like ad copy: cleaned, instruction-like sentences replaced, lengths capped. Pictures
 * never travel in this block (the storyboard goes as a separate asset), and neither do the names of the tools and
 * models that did the seeing and listening.
 */

/** One key frame as the engine gets it. */
export type EngineFrame = {
  t: number; why: "hook" | "cut" | "end" | "fill" | "frame"; text_on_screen: string[]; product_visible: boolean; brand_visible: boolean;
  cta_visible: boolean; price_or_offer: string[]; interpreted: string[];
};
/** The media block an engine gets for one uploaded ad. */
export type EngineMediaFacts = {
  kind: CreativeEvidence["kind"]; duration_s: number | null; aspect: "vertical" | "square" | "landscape" | null; has_audio: boolean | null;
  frames: EngineFrame[]; transcript: { start: number; end: number; text: string }[];
  sound: { loudness_lufs: number | null; speech_share: number | null; words_per_minute: number | null; silences: [number, number][] } | null;
  measured: { code: string; severity: "high" | "medium" | "low"; range: string; message: string }[];
  coverage: "complete" | "partial"; limitations: string[];
};

const MAX_FRAMES = 24;
const MAX_LINES = 400;
const t1 = (x: number) => Math.round(Math.max(0, Math.min(600, x)) * 10) / 10;
const safe = (s: string, max: number) => neutralize(cleanText(s, max)).text.trim();
const list = (xs: string[], n: number, max: number) => xs.slice(0, n).map((x) => safe(x, max)).filter(Boolean);

/** Shapes a checked creative evidence record for an engine. */
export function engineMediaFacts(e: CreativeEvidence): EngineMediaFacts {
  const frames = e.frames.filter((f) => f.seen && !f.seen.missing).slice(0, MAX_FRAMES).map((f): EngineFrame => ({
    t: t1(f.t), why: f.why as EngineFrame["why"],
    text_on_screen: list(f.seen!.textOnScreen, 12, 200), product_visible: f.seen!.productVisible, brand_visible: f.seen!.brandVisible,
    cta_visible: f.seen!.ctaVisible, price_or_offer: list(f.seen!.priceOrOffer, 6, 200), interpreted: list(f.seen!.interpreted, 6, 200),
  }));
  const transcript = (e.transcript?.segments ?? []).slice(0, MAX_LINES).flatMap((g) => {
    const text = safe(g.text, 500);
    return text ? [{ start: t1(Math.min(g.from, g.to)), end: t1(Math.max(g.from, g.to)), text }] : [];
  });
  const s = e.sound;
  return {
    kind: e.kind, duration_s: e.durationSeconds === null ? null : t1(e.durationSeconds),
    aspect: e.aspect === "vertical" || e.aspect === "square" || e.aspect === "landscape" ? e.aspect : null, has_audio: e.hasAudio,
    frames, transcript,
    sound: s ? { loudness_lufs: s.loudnessLufs, speech_share: s.speechShare, words_per_minute: s.wordsPerMinute,
      silences: s.silences.slice(0, 50).map((x) => [t1(Math.min(x.from, x.to)), t1(Math.max(x.from, x.to))] as [number, number]) } : null,
    measured: e.flags.slice(0, 40).flatMap((f) => {
      const message = safe(f.message, 300);
      return message ? [{ code: f.code, severity: f.severity, range: safe(f.range, 20), message }] : [];
    }),
    coverage: e.coverage, limitations: list(e.limitations, 10, 300),
  };
}

/** The picture an engine is shown for a video: its storyboard, or the first key frame that fitted in the record. */
export function videoPicture(e: CreativeEvidence): Uint8Array | null {
  const b64 = e.storyboard ?? e.frames.find((f) => f.jpeg)?.jpeg ?? null;
  return b64 ? new Uint8Array(Buffer.from(b64, "base64")) : null;
}
