/**
 * Cross-model validation and the calibration record. Where two models answer overlapping questions (a segment's fit, an
 * option's appeal, the top objections, price acceptance), their findings are compared and conflicts flagged, so a
 * business never acts on one model's answer when another model disagrees.
 */
import type { ModelType, ResearchResult } from "./types";

/** What a research prediction is checked against. */
export type Dimension = "segment_fit" | "option_score" | "top_objection" | "price_acceptance" | "purchase_intent";
/** One comparable finding from a result. */
export type Finding = { dimension: Dimension; subject: string; value: number };

/** A gap this big (out of 100) between two models is a conflict. */
export const CONFLICT_GAP = 25;
/** An objection ranked this high by one model and missing from the other is a conflict. */
export const TOP_OBJECTIONS = 3;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9$%£€]+/g, " ").trim();

/** The comparable findings in a result: what the engine listed, plus segments, option scores and ranked objections. */
export function findingsOf(r: ResearchResult): Finding[] {
  const out = new Map<string, Finding>();
  const put = (f: Finding) => { const k = `${f.dimension}|${norm(f.subject)}`; if (!out.has(k)) out.set(k, { ...f, subject: norm(f.subject) }); };
  for (const f of r.findings) put({ dimension: f.dimension, subject: f.subject, value: f.value });
  for (const s of r.scores) put({ dimension: s.kind === "option" ? "option_score" : "segment_fit", subject: s.label, value: s.score });
  for (const s of [...r.segments.best, ...r.segments.worst]) put({ dimension: "segment_fit", subject: s.segment, value: s.score });
  for (const o of r.objections) put({ dimension: "top_objection", subject: o.label, value: o.rank });
  return [...out.values()].filter((f) => f.subject.length > 0);
}

/** How two models' findings compare. */
export type Comparison = { dimension: Dimension; subject: string; value: number; otherValue: number; verdict: "agree" | "conflict" };

/** Compares two results from different models. Only findings both models have are compared, except top objections. */
export function compare(a: { modelType: ModelType | string; result: ResearchResult }, b: { modelType: ModelType | string; result: ResearchResult }): Comparison[] {
  if (a.modelType === b.modelType) return [];
  const fa = findingsOf(a.result), fb = findingsOf(b.result);
  const key = (f: Finding) => `${f.dimension}|${f.subject}`;
  const mb = new Map(fb.map((f) => [key(f), f]));
  const out: Comparison[] = [];
  for (const f of fa) {
    if (f.dimension === "top_objection") continue;
    const g = mb.get(key(f));
    if (!g) continue;
    out.push({ dimension: f.dimension, subject: f.subject, value: f.value, otherValue: g.value, verdict: Math.abs(f.value - g.value) >= CONFLICT_GAP ? "conflict" : "agree" });
  }
  // Objections: one model's top three against the other's whole list (both have objections at all).
  const oa = fa.filter((f) => f.dimension === "top_objection"), ob = fb.filter((f) => f.dimension === "top_objection");
  if (oa.length && ob.length) {
    const inB = new Map(ob.map((f) => [f.subject, f.value])), inA = new Map(oa.map((f) => [f.subject, f.value]));
    for (const f of oa.filter((x) => x.value <= TOP_OBJECTIONS)) out.push({ dimension: "top_objection", subject: f.subject, value: f.value, otherValue: inB.get(f.subject) ?? 0, verdict: inB.has(f.subject) ? "agree" : "conflict" });
    for (const f of ob.filter((x) => x.value <= TOP_OBJECTIONS && !inA.has(x.subject))) out.push({ dimension: "top_objection", subject: f.subject, value: 0, otherValue: f.value, verdict: "conflict" });
  }
  return out;
}

/** What is saved for later scoring against real results (calibration store). */
export type Prediction = {
  modelType: string;
  topObjections: { label: string; rank: number; share: number }[];
  bestSegments: string[];
  worstSegments: string[];
  optionScores: { label: string; score: number }[];
  findings: Finding[];
  confidence: "low" | "medium" | "high";
};

/** Options scored, or, with no options (Market), the price the run tested and how well it was accepted. */
function optionScoresOf(r: ResearchResult): { label: string; score: number }[] {
  const options = r.scores.filter((s) => s.kind === "option").map((s) => ({ label: s.label, score: s.score }));
  return options.length ? options : r.findings.filter((f) => f.dimension === "price_acceptance").map((f) => ({ label: f.subject, score: f.value }));
}

/** The prediction to record from a result, for checking against reality later. */
export function predictionOf(modelType: string, r: ResearchResult): Prediction {
  return {
    modelType,
    topObjections: r.objections.slice(0, 5).map((o) => ({ label: o.label, rank: o.rank, share: o.frequency })),
    bestSegments: r.segments.best.map((s) => s.segment),
    worstSegments: r.segments.worst.map((s) => s.segment),
    optionScores: optionScoresOf(r),
    findings: findingsOf(r),
    confidence: r.confidence.level,
  };
}
