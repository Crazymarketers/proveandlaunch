import { z } from "zod";
import { critiqueScore, overallScore } from "../ad-test";
import { checkRewrites } from "../ad-guard";
import { AD_DIMENSIONS, AD_RUBRIC, CRITIQUE_EVIDENCE, type Ad, type AdCritique, type AdDimension, type AdGoal, type AdMediaFeedback, type AdRewrite, type ResearchResultInput } from "../types";

/**
 * Maps the TinyTroupe ad_test scenario's answer (EngineAdResult, written by
 * engines/tinytroupe/service/scenarios/ad_test/core.py) onto the standard ResearchResult plus the adTest block.
 * The engine is outside our trust boundary: its document is checked here first, overall scores and rankings are
 * recomputed from the per-dimension scores, and rewrites go through the rewrite guard.
 */

const S = (max: number) => z.string().max(max * 4).transform((s) => s.trim().slice(0, max)).pipe(z.string().min(1));
const P100 = z.number().min(0).max(100);
const Level = z.enum(["low", "medium", "high"]);

/** The Ad test engine's raw answer. Everything is length-capped; nothing from it is trusted. */
export const EngineAdResultSchema = z.object({
  llm_model: S(80).optional(),
  verdict: S(300).optional(),
  personas: z.array(z.object({
    id: S(60), segment: S(120).optional(), summary: S(400), first_reaction: S(600),
    final_stance: z.enum(["strong_yes", "yes", "neutral", "no", "strong_no"]), final_position: S(600), quote: S(400),
    objections: z.array(S(200)).max(8).default([]),
  })).min(1).max(200),
  ads: z.array(z.object({
    ad_id: S(40),
    dims: z.object(Object.fromEntries(AD_DIMENSIONS.map((d) => [d, P100])) as Record<AdDimension, typeof P100>),
    objection_rate: z.number().min(0).max(1),
    strengths: z.array(S(200)).max(10).default([]),
    weaknesses: z.array(S(200)).max(10).default([]),
    objections: z.array(S(200)).max(10).default([]),
    moved: z.enum(["up", "down", "none"]).default("none"),
    n: z.number().int().min(0),
    // Checked on their own (critiqueOf, mediaOf): a bad critique or feedback block is dropped, not the whole result.
    critique: z.unknown().optional(),
    media: z.unknown().optional(),
  })).min(1).max(20),
  segments: z.array(z.object({ segment: S(120), scores: z.record(z.string().max(40), P100), why: S(400).optional() })).max(8).default([]),
  themes: z.array(z.object({ label: S(120), detail: S(600), frequency: z.number().min(0).max(1), severity: Level })).max(15).default([]),
  objections: z.array(z.object({ label: S(120), detail: S(600), frequency: z.number().min(0).max(1), severity: Level })).max(15).default([]),
  rewrites: z.array(z.object({
    of_ad_id: S(40), headline: S(150).optional(), body: S(1500).optional(), cta: S(60).optional(), offer: S(300).optional(), script: S(4000).optional(),
    what_changed: z.array(S(200)).min(1).max(5),
  })).max(3).default([]),
  shortlist: z.array(z.object({ ad_id: S(40).optional(), rewrite_of: S(40).optional(), why: S(400), hypothesis: S(400), success_metric: S(200) })).max(3).default([]),
  partial: z.boolean().default(false),
});
/** A parsed Ad test engine answer. */
export type EngineAdResult = z.output<typeof EngineAdResultSchema>;

/** What the adapter knows about the run from its own records (never from the engine). */
export type MapContext = {
  goal: AdGoal;
  ads: (Pick<Ad, "id" | "name"> & Partial<Pick<Ad, "headline" | "body" | "cta" | "offer" | "script" | "format">>)[];
  audience: { industries: string[]; companySizes: string[]; locations: string[]; jobTitles: string[] };
  personaCount: number;
  rounds: number;
  usage: { prompt: number; completion: number };
  durationMs: number;
  engineCommit: string;
  llmModel: string;
  centsPerMillionTokens: number;
  /** The engine stopped at the budget or was stopped, and this is its last partial result. */
  partial: boolean;
};

const withDefined = <T extends Record<string, unknown>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

const METRIC: Record<AdGoal, string> = { clicks: "Click-through rate", sign_ups: "Sign-up rate", purchases: "Purchase rate" };
const GOAL_WORD: Record<AdGoal, string> = { clicks: "clicks", sign_ups: "sign-ups", purchases: "purchases" };
const plain = (s: string, n = 80) => { const t = s.replace(/[.!?]+/g, "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t; };
const SIZE = /(\d[\d,]*)\s*[–-]\s*(\d[\d,]*)/;

function companySize(sizes: string[]) {
  const m = sizes.map((s) => s.match(SIZE)).find(Boolean);
  if (!m) return { minEmployees: 1, maxEmployees: null, label: "Any size" };
  const a = Number(m[1].replace(/,/g, "")) || 1, b = Number(m[2].replace(/,/g, "")) || a;
  return { minEmployees: Math.max(1, Math.min(a, b)), maxEmployees: Math.max(a, b), label: `${Math.min(a, b)}–${Math.max(a, b)}` };
}

const S0 = (max: number) => z.string().max(max * 4).transform((s) => s.trim().slice(0, max));
const Share = z.number().min(0).max(1);

const EngineCritique = z.object({
  criteria: z.array(z.object({ key: z.enum(AD_RUBRIC), score: z.number(), why: S(200), evidence: z.array(z.unknown()).max(20).default([]) })).max(20),
  top_fixes: z.array(S(200)).max(10).default([]),
});

/** The critic's scores, checked: all eight criteria once each, 0-5, citations that look like citations; the score is ours. */
function critiqueOf(raw: unknown): AdCritique | undefined {
  const p = EngineCritique.safeParse(raw);
  if (!p.success) return undefined;
  const byKey = new Map(p.data.criteria.map((c) => [c.key, c]));
  if (byKey.size !== AD_RUBRIC.length || p.data.criteria.length !== AD_RUBRIC.length) return undefined;
  const criteria = AD_RUBRIC.map((key) => {
    const c = byKey.get(key)!;
    const evidence = c.evidence.filter((x): x is string => typeof x === "string" && CRITIQUE_EVIDENCE.test(x));
    return { key, score: Math.round(Math.max(0, Math.min(5, Number.isFinite(c.score) ? c.score : 0))), why: c.why, evidence: [...new Set(evidence)].slice(0, 4) };
  });
  return { score: critiqueScore(Object.fromEntries(criteria.map((c) => [c.key, c.score])) as Record<(typeof AD_RUBRIC)[number], number>), criteria, topFixes: p.data.top_fixes.slice(0, 3) };
}

const EngineMedia = z.object({
  kind: z.enum(["video", "audio"]), duration_s: z.number().min(0).max(600).nullable().default(null),
  hook_hold: Share, sound_off: P100.nullable().default(null), voice_match: P100.nullable().default(null),
  brand_at: z.number().min(0).max(600).nullable().default(null), brand_share: Share.default(0), watched_through: Share,
  moments: z.array(z.object({ at: z.number(), stopped: Share, reasons: z.array(S(120)).max(10).default([]), seen: S0(200).default(""), said: S0(200).default("") })).max(20).default([]),
  coverage: z.enum(["complete", "partial"]).default("partial"),
});
const clock = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

/** Timestamp feedback for one ad, checked: moments must fall inside the ad; the time ranges are written by us. */
function mediaOf(raw: unknown, format: string | undefined): AdMediaFeedback | undefined {
  const p = EngineMedia.safeParse(raw);
  if (!p.success || (format && format !== p.data.kind)) return undefined;
  const m = p.data;
  const end = m.duration_s ?? 600;
  return {
    kind: m.kind, durationSeconds: m.duration_s, hookHold: m.hook_hold, soundOff: m.kind === "video" ? m.sound_off : null, voiceMatch: m.kind === "video" ? m.voice_match : null,
    brandAt: m.brand_at !== null && m.brand_at <= end ? m.brand_at : null, brandShare: m.brand_share, watchedThrough: m.watched_through,
    moments: m.moments.filter((x) => Number.isFinite(x.at) && x.at >= 0 && x.at <= end).sort((a, b) => a.at - b.at).slice(0, 5)
      .map((x) => ({ at: Math.floor(x.at), range: `${clock(x.at)}–${clock(Math.floor(x.at) + 1)}`, stopped: x.stopped, reasons: x.reasons.slice(0, 3), seen: x.seen, said: x.said })),
    coverage: m.coverage,
  };
}

/** Throws (with the zod issues) when the engine's document isn't one; the job then fails the run as incomplete. */
export function mapAdResult(raw: unknown, ctx: MapContext): ResearchResultInput {
  const e = EngineAdResultSchema.parse(raw);
  const known = new Map(ctx.ads.map((a) => [a.id, a]));
  const engineAds = e.ads.filter((a) => known.has(a.ad_id) && !e.ads.slice(0, e.ads.indexOf(a)).some((b) => b.ad_id === a.ad_id));
  if (engineAds.length < 2) throw new Error("The engine scored fewer than 2 of the ads");

  // Overall scores and ranks are ours, from the per-dimension scores and the business's goal.
  const ranked = engineAds
    .map((a) => ({ a, overall: overallScore(a.dims, ctx.goal) }))
    .sort((x, y) => y.overall - x.overall || x.a.ad_id.localeCompare(y.a.ad_id));
  const name = (id: string) => known.get(id)!.name;
  const ads = ranked.map(({ a, overall }, i) => ({
    rank: i + 1, adId: a.ad_id, name: plain(name(a.ad_id), 80) || a.ad_id, overall,
    dimensions: { ...a.dims, objectionRate: a.objection_rate },
    strengths: a.strengths.slice(0, 5), weaknesses: a.weaknesses.slice(0, 5), topObjections: a.objections.slice(0, 5), movedInDiscussion: a.moved,
    ...withDefined({ critique: critiqueOf(a.critique), media: mediaOf(a.media, known.get(a.ad_id)!.format) }),
  }));
  const ids = new Set(ads.map((a) => a.adId));

  // Rewrites: only of the ads we know, then through the guard (no new links, emails, phones, tags or instructions).
  const proposed: AdRewrite[] = e.rewrites.filter((r) => ids.has(r.of_ad_id)).map((r) => ({
    ofAdId: r.of_ad_id, headline: r.headline, body: r.body, cta: r.cta, offer: r.offer, script: r.script, whatChanged: r.what_changed,
  })).map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined)) as AdRewrite);
  const rewrites = checkRewrites(proposed, ctx.ads.map((a) => ({ ...a, format: "text" as const }))).kept;
  const rewritten = new Set(rewrites.map((r) => r.ofAdId));

  // Shortlist: the engine's picks that still point at something real, topped up from the ranking to 2, at most 3.
  const metric = METRIC[ctx.goal];
  const shortlist: { adId?: string; rewriteOf?: string; why: string; hypothesis: string; successMetric: string }[] = [];
  const key = (x: { adId?: string; rewriteOf?: string }) => (x.adId ? `a:${x.adId}` : `r:${x.rewriteOf}`);
  for (const s of e.shortlist) {
    const entry = s.ad_id && ids.has(s.ad_id) ? { adId: s.ad_id } : s.rewrite_of && rewritten.has(s.rewrite_of) ? { rewriteOf: s.rewrite_of } : null;
    if (!entry || shortlist.some((x) => key(x) === key(entry)) || shortlist.length >= 3) continue;
    shortlist.push({ ...entry, why: s.why, hypothesis: s.hypothesis, successMetric: s.success_metric });
  }
  for (const a of ads) {
    if (shortlist.length >= 2) break;
    if (shortlist.some((x) => x.adId === a.adId)) continue;
    shortlist.push({ adId: a.adId, why: `Ranked ${a.rank} of ${ads.length} in the simulation.`, hypothesis: `"${plain(a.name, 60)}" earns more ${GOAL_WORD[ctx.goal]} than the other ads.`, successMetric: `${metric} over 1,000 impressions` });
  }

  // Segments: average per segment over the ads it scored.
  const segScores = e.segments.map((s) => {
    const entries = Object.entries(s.scores).filter(([id]) => ids.has(id));
    const avg = entries.length ? entries.reduce((t, [, v]) => t + v, 0) / entries.length : 0;
    const sorted = entries.sort((x, y) => y[1] - x[1]);
    return { segment: s.segment, score: Math.round(avg), why: s.why, best: sorted[0]?.[0], worst: sorted.at(-1)?.[0] };
  }).filter((s) => s.best && s.worst);
  const bySeg = [...segScores].sort((a, b) => b.score - a.score);
  const top = ads[0];
  const segRow = (s: (typeof bySeg)[number], best: boolean) => ({
    segment: s.segment, score: s.score,
    why: s.why ?? (best ? `Liked "${plain(name(s.best!), 50)}" most.` : `Least moved by the ads; "${plain(name(s.worst!), 50)}" did worst here.`),
  });
  const segments = bySeg.length
    ? { best: bySeg.slice(0, Math.min(2, Math.ceil(bySeg.length / 2))).map((s) => segRow(s, true)), worst: bySeg.slice(-Math.min(2, Math.floor(bySeg.length / 2) || 1)).reverse().map((s) => segRow(s, false)) }
    : { best: [{ segment: "All buyers", score: Math.round(top.overall), why: `"${plain(top.name, 50)}" led overall.` }], worst: [{ segment: "All buyers", score: Math.round(ads.at(-1)!.overall), why: `"${plain(ads.at(-1)!.name, 50)}" trailed overall.` }] };

  const personas = e.personas.slice(0, 50).map((p) => ({
    personaId: p.id, summary: p.summary, firstReaction: p.first_reaction, finalStance: p.final_stance, finalPosition: p.final_position, quote: p.quote, objections: p.objections,
  }));
  const rankList = <T extends { frequency: number; severity: "low" | "medium" | "high" }>(xs: T[]) => {
    const sev = { high: 3, medium: 2, low: 1 } as const;
    return [...xs].sort((a, b) => sev[b.severity] - sev[a.severity] || b.frequency - a.frequency).slice(0, 15).map((x, i) => ({ rank: i + 1, ...x }));
  };

  const weakest = (a: (typeof ads)[number]) => (AD_DIMENSIONS as readonly AdDimension[]).reduce((w, d) => (a.dimensions[d] < a.dimensions[w] ? d : w), "attention" as AdDimension);
  const recommendations = [
    { change: `Put your spend behind "${plain(top.name, 60)}" first.`, why: `It scored ${Math.round(top.overall)} out of 100 for ${GOAL_WORD[ctx.goal]}, the highest of the ${ads.length} ads.`, expectedImpact: "high" as const },
    ...(top.weaknesses[0] ? [{ change: `Fix the top ad's weak spot: ${plain(top.weaknesses[0], 120).toLowerCase()}.`, why: `Its lowest score was ${weakest(top)}.`, expectedImpact: "medium" as const }] : []),
    ...(top.topObjections[0] ? [{ change: `Answer "${plain(top.topObjections[0], 120)}" in the ad itself.`, why: "It was the reason to reject that came up most for the leading ad.", expectedImpact: "medium" as const }] : []),
    { change: `Drop or rework "${plain(ads.at(-1)!.name, 60)}".`, why: `It ranked last with ${Math.round(ads.at(-1)!.overall)} out of 100.`, expectedImpact: "low" as const },
  ].map((r, i) => ({ rank: i + 1, ...r }));

  const total = ctx.usage.prompt + ctx.usage.completion;
  const confidenceLevel = ctx.partial || ctx.personaCount < 15 ? "low" : ctx.personaCount >= 40 && ads[0].overall - (ads[1]?.overall ?? 0) >= 5 ? "high" : "medium";
  const reasons = [
    `${ctx.personaCount} simulated buyers judged each ad on their own, then discussed them over ${ctx.rounds} round${ctx.rounds === 1 ? "" : "s"}.`,
    ...(ctx.partial ? ["The run reached its budget before finishing, so these results are partial."] : []),
    ...(ads.length > 1 && ads[0].overall - ads[1].overall < 3 ? ["The top two ads scored within 3 points of each other; test both."] : []),
    "Simulated opinions, not real buyers: confirm with a small real-world test.",
  ];

  return {
    verdict: e.verdict && (e.verdict.match(/[.!?](\s|$)/g) ?? []).length <= 1 && !/tinytroupe/i.test(e.verdict)
      ? e.verdict
      : `"${plain(top.name, 60)}" is the strongest of your ${ads.length} ads for ${GOAL_WORD[ctx.goal]}, scoring ${Math.round(top.overall)} out of 100.`,
    confidence: { level: confidenceLevel, reasons: reasons.slice(0, 5) },
    scores: ads.map((a) => ({ kind: "option" as const, label: name(a.adId).slice(0, 300), score: a.overall, n: engineAds.find((x) => x.ad_id === a.adId)!.n })),
    personaReactions: personas,
    themes: rankList(e.themes),
    objections: rankList(e.objections),
    segments,
    recommendations,
    suggestedTests: shortlist.map((s) => ({
      name: s.adId ? `Test "${plain(name(s.adId), 80)}"` : `Test the rewrite of "${plain(name(s.rewriteOf!), 70)}"`,
      method: "ad" as const, hypothesis: s.hypothesis, successMetric: s.successMetric, effort: "low" as const,
    })),
    buyerProfile: {
      industries: ctx.audience.industries.slice(0, 10),
      companySize: companySize(ctx.audience.companySizes),
      locations: ctx.audience.locations.slice(0, 10),
      jobTitles: (ctx.audience.jobTitles.length ? ctx.audience.jobTitles : ["Decision maker"]).slice(0, 15),
      signals: [],
    },
    evidence: [
      { id: "E1", title: "Simulated buyer panel (simulated opinion, not real buyers)", url: null, kind: "simulation" as const },
      { id: "E2", title: "Your ads, brief and audience", url: null, kind: "business_data" as const },
    ],
    runMetadata: {
      modelType: "ad_test",
      engine: "tinytroupe",
      engineCommit: ctx.engineCommit,
      llmModel: ctx.llmModel,
      personaCount: ctx.personaCount,
      rounds: ctx.rounds,
      tokens: { prompt: ctx.usage.prompt, completion: ctx.usage.completion, total },
      cost: { amountCents: Math.ceil((total * ctx.centsPerMillionTokens) / 1e6), currency: "USD" },
      durationMs: ctx.durationMs,
    },
    adTest: {
      goal: ctx.goal,
      ads,
      segmentDifferences: segScores.slice(0, 8).map((s) => ({ segment: s.segment, bestAdId: s.best!, worstAdId: s.worst!, note: s.why ?? `Liked "${plain(name(s.best!), 50)}" most and "${plain(name(s.worst!), 50)}" least.` })),
      rewrites,
      shortlist,
    },
  };
}
