import { z } from "zod";
import type { BusinessResult, Lever, ResearchResult } from "./types";
import { SENTIMENT_OF } from "./results-view";

/**
 * Desired-outcome mode, the pure part: what a target is, how it is measured on a result, which changes to try next,
 * when to stop, and what worked. No database or engine here, so every rule is tested on its own.
 */

const CONTROL = /[\u0000-\u001F\u007F]/g;
const label = (max: number) => z.string().transform((s) => s.replace(CONTROL, "").trim()).pipe(z.string().min(1, "Pick a value").max(max));

/** A desired outcome a business sets, like a purchase intent share or a price accepted. */
export const TargetSchema = z.discriminatedUnion("kind", [
  /** "60% purchase intent among Texas clinic owners", "price accepted by 50% of the buying group". */
  z.object({ kind: z.literal("positive_share"), percent: z.number().int().min(1, "Pick 1% to 100%").max(100, "Pick 1% to 100%"), segment: label(120).optional() }).strict(),
  /** "Our ad above the competitor's": predicted appeal, not a click-through rate. */
  z.object({ kind: z.literal("option_beats"), option: label(300), rival: label(300) }).strict()
    .refine((t) => t.option !== t.rival, { message: "Pick two different options", path: ["rival"] }),
  /** "Backlash risk low": at most this share negative, and no serious objection raised by many. */
  z.object({ kind: z.literal("backlash_low"), maxNegativePercent: z.number().int().min(0).max(50, "Pick 0% to 50%") }).strict(),
  /** "Option scores at least N". No option: the best one. */
  z.object({ kind: z.literal("option_score"), option: label(300).optional(), minScore: z.number().int().min(1).max(100, "Pick a score up to 100") }).strict(),
]);
/** A validated desired outcome. */
export type Target = z.output<typeof TargetSchema>;

/** A serious objection this common counts as backlash, whatever the negative share. */
export const BACKLASH_OBJECTION_SHARE = 0.3;
/** Less than this much better, two rounds running, means progress has flattened. */
export const FLAT_POINTS = 2;
/** Rounds without progress before a goal stops as "flattened". */
export const FLAT_ROUNDS = 2;
/** Changes tried per round (one run each). */
export const CHANGES_PER_ROUND = 3;
/** Rounds a goal may run unless the business sets another number. */
export const DEFAULT_MAX_ROUNDS = 3;

/** A target in words, like "60% purchase intent among clinic owners". */
export function describeTarget(t: Target): string {
  switch (t.kind) {
    case "positive_share": return `At least ${t.percent}% say yes${t.segment ? ` among ${t.segment}` : ""}`;
    case "option_beats": return `"${t.option}" scores above "${t.rival}" (predicted appeal, not click-through rate)`;
    case "backlash_low": return `Backlash risk low: no more than ${t.maxNegativePercent}% negative and no serious objection raised by ${Math.round(BACKLASH_OBJECTION_SHARE * 100)}% or more`;
    case "option_score": return `${t.option ? `"${t.option}"` : "The best option"} scores at least ${t.minScore} out of 100`;
  }
}

type AnyResult = BusinessResult | ResearchResult;
/** How close a result is to the target, or why it can't be measured. */
export type Measure =
  | { ok: true; value: number; unit: "%" | "points"; met: boolean; gap: number; progress: number; display: string }
  | { ok: false; reason: string };

const norm = (s: string) => s.trim().toLowerCase();
const scoreOf = (r: AnyResult, option: string) => r.scores.find((s) => norm(s.label) === norm(option))?.score;

/**
 * Measures a target on one result. `progress` is always "higher is better" (so rounds can be compared whatever the
 * target), and `gap` is how far from the target, 0 once it is met.
 */
export function measure(t: Target, r: AnyResult): Measure {
  if (t.kind === "positive_share") {
    const ps = t.segment ? r.personaReactions.filter((p) => p.segment && norm(p.segment) === norm(t.segment!)) : r.personaReactions;
    if (!ps.length) return { ok: false, reason: t.segment ? `No simulated personas in "${t.segment}" this time.` : "No persona reactions to measure." };
    const value = Math.round((ps.filter((p) => SENTIMENT_OF[p.finalStance] === "positive").length / ps.length) * 100);
    const gap = Math.max(0, t.percent - value);
    return { ok: true, value, unit: "%", met: value >= t.percent, gap, progress: value, display: `${value}% say yes` };
  }
  if (t.kind === "option_beats") {
    const a = scoreOf(r, t.option), b = scoreOf(r, t.rival);
    if (a === undefined || b === undefined) return { ok: false, reason: "Both options need a score in the result." };
    const value = Math.round(a - b);
    return { ok: true, value, unit: "points", met: a > b, gap: a > b ? 0 : b - a + 1, progress: value, display: `${value >= 0 ? "+" : ""}${value} points vs "${t.rival}"` };
  }
  if (t.kind === "backlash_low") {
    const ps = r.personaReactions;
    if (!ps.length) return { ok: false, reason: "No persona reactions to measure." };
    const value = Math.round((ps.filter((p) => SENTIMENT_OF[p.finalStance] === "negative").length / ps.length) * 100);
    const serious = r.objections.some((o) => o.severity === "high" && o.frequency >= BACKLASH_OBJECTION_SHARE);
    const met = value <= t.maxNegativePercent && !serious;
    return { ok: true, value, unit: "%", met, gap: Math.max(0, value - t.maxNegativePercent) + (serious ? 1 : 0), progress: -value - (serious ? 10 : 0),
      display: `${value}% negative${serious ? ", serious objection still common" : ""}` };
  }
  const score = t.option ? scoreOf(r, t.option) : Math.max(...r.scores.map((s) => s.score));
  if (score === undefined || !Number.isFinite(score)) return { ok: false, reason: `"${t.option}" has no score in the result.` };
  const value = Math.round(score);
  return { ok: true, value, unit: "points", met: value >= t.minScore, gap: Math.max(0, t.minScore - value), progress: value, display: `${value} out of 100` };
}

/** Whether a target can be measured on this result at all (checked before a run of rounds starts). */
export function measurable(t: Target, r: AnyResult): string | null {
  const m = measure(t, r);
  return m.ok ? null : m.reason;
}

/** A change to try in the next round: the lever, what changes and the new proposal. */
export type Change = { lever: Lever; change: string; proposal: string };
const key = (s: string) => norm(s).replace(/[^a-z0-9]+/g, " ").trim();

/**
 * The next changes to try: the result's recommendations that pull a lever, best ranked first, never one already tried.
 * Up to CHANGES_PER_ROUND.
 */
export function proposeChanges(r: AnyResult, tried: string[], k = CHANGES_PER_ROUND): Change[] {
  const seen = new Set(tried.map(key));
  const out: Change[] = [];
  for (const x of [...r.recommendations].sort((a, b) => a.rank - b.rank)) {
    if (!x.lever || seen.has(key(x.change))) continue;
    seen.add(key(x.change));
    out.push({ lever: x.lever, change: x.change, proposal: x.proposal ?? x.change });
    if (out.length >= k) break;
  }
  return out;
}

/** How each lever is shown. */
export const LEVER_LABELS: Record<Lever, string> = { message: "Message", offer: "Offer", price: "Price", feature: "Feature", audience: "Audience", timing: "Timing" };

/**
 * The brief (and for audience changes, the audience) for one variant: the base with the change written in. Kept within
 * the brief's 4,000 and the audience description's 1,000 characters.
 */
export function applyChange<A extends { description: string }>(base: { brief: string; audience: A }, c: Change): { brief: string; audience: A } {
  const add = `\n\nChange to test (${LEVER_LABELS[c.lever].toLowerCase()}): ${c.proposal}`;
  const brief = base.brief.slice(0, Math.max(20, 4000 - add.length)) + add;
  if (c.lever !== "audience") return { brief: brief.slice(0, 4000), audience: base.audience };
  const desc = `${base.audience.description} Focus: ${c.proposal}`.slice(0, 1000);
  return { brief: brief.slice(0, 4000), audience: { ...base.audience, description: desc } };
}

/** Why a goal stopped. */
export type StopReason = "reached" | "flattened" | "limit";
/**
 * After a round: stop when the target is met, when the best result improved by less than FLAT_POINTS for FLAT_ROUNDS
 * rounds in a row, or when the round limit is used up. `best` is the best progress after each round, round 0 (the
 * original run) first.
 */
export function stopReason(best: number[], met: boolean, roundsDone: number, maxRounds: number): StopReason | null {
  if (met) return "reached";
  if (best.length > FLAT_ROUNDS) {
    const recent = best.slice(-(FLAT_ROUNDS + 1));
    if (recent.every((v, i) => i === 0 || v - recent[i - 1] < FLAT_POINTS)) return "flattened";
  }
  if (roundsDone >= maxRounds) return "limit";
  return null;
}

/** How each stop reason is shown. */
export const STOP_LABELS: Record<StopReason | "stopped", string> = {
  reached: "Target reached",
  flattened: "Stopped: improvements flattened out",
  limit: "Stopped: round limit reached",
  stopped: "Stopped by your team",
};

/** What worked and what didn't: each tried change against the version it started from. */
export function summarise(variants: { lever: Lever; change: string; delta: number | null }[]) {
  const measured = variants.filter((v): v is typeof v & { delta: number } => v.delta !== null);
  const worked = measured.filter((v) => v.delta > 0).sort((a, b) => b.delta - a.delta);
  const didnt = measured.filter((v) => v.delta <= 0).sort((a, b) => a.delta - b.delta);
  const byLever = new Map<Lever, number[]>();
  for (const v of measured) byLever.set(v.lever, [...(byLever.get(v.lever) ?? []), v.delta]);
  const levers = [...byLever].map(([lever, ds]) => ({ lever, average: Math.round((ds.reduce((a, b) => a + b, 0) / ds.length) * 10) / 10, tries: ds.length }))
    .sort((a, b) => b.average - a.average);
  return { worked, didnt, levers };
}
