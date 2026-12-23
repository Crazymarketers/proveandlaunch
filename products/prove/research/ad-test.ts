/**
 * Ad test scoring and cost estimate. Pure functions shared by the app, the demo engine and the tests; the engine
 * scenario (engines/tinytroupe/service/scenarios/ad_test/core.py) keeps a copy of GOAL_WEIGHTS, checked against
 * products/prove/tests/research/fixtures/goal-weights.json.
 */
import { registerModelProfile, type PlanShape } from "./profiles";
import type { AdDimension, AdGoal, AdRubricKey, AdTestInputs } from "./types";

/**
 * How much each dimension counts toward an ad's overall score, by the business's goal. Each row adds up to 1.
 * Clicks lean on stopping the scroll; purchases lean on intent and trust; sign-ups sit between.
 */
export const GOAL_WEIGHTS: Record<AdGoal, Record<AdDimension, number>> = {
  clicks: { attention: 0.35, emotion: 0.2, trust: 0.1, intent: 0.15, memorability: 0.1, differentiation: 0.1 },
  sign_ups: { attention: 0.2, emotion: 0.15, trust: 0.2, intent: 0.25, memorability: 0.1, differentiation: 0.1 },
  purchases: { attention: 0.1, emotion: 0.1, trust: 0.3, intent: 0.35, memorability: 0.05, differentiation: 0.1 },
};

/** The goal-weighted overall score, 0 to 100, one decimal. */
export function overallScore(dims: Record<AdDimension, number>, goal: AdGoal): number {
  const w = GOAL_WEIGHTS[goal];
  const total = (Object.keys(w) as AdDimension[]).reduce((sum, k) => sum + w[k] * Math.max(0, Math.min(100, dims[k])), 0);
  return Math.round(total * 10) / 10;
}

/**
 * How much each criterion counts toward the expert critique's score (the creative spec): hook, relevance, clarity and
 * offer 15% each; trust, differentiation, CTA and execution 10% each. The engine scenario keeps a copy, checked against
 * products/prove/tests/research/fixtures/critique-weights.json.
 */
export const CRITIQUE_WEIGHTS: Record<AdRubricKey, number> = {
  hook: 0.15, relevance: 0.15, clarity: 0.15, offer: 0.15, trust: 0.1, differentiation: 0.1, cta: 0.1, execution: 0.1,
};

/** The expert critique's score, 0 to 100, one decimal, from 0-5 scores per criterion. */
export function critiqueScore(scores: Record<AdRubricKey, number>): number {
  const total = (Object.keys(CRITIQUE_WEIGHTS) as AdRubricKey[]).reduce((sum, k) => sum + CRITIQUE_WEIGHTS[k] * (Math.max(0, Math.min(5, scores[k])) / 5) * 100, 0);
  return Math.round(total * 10) / 10;
}

/** Tokens one LLM call of each kind uses (prompt plus answer), before the safety margin. Calibrate on real runs. */
export const TOKENS = {
  setup: 900, judge: 1600, judgeImage: 2500, recall: 1200, discuss: 2200, rank: 1400, adversarial: 2500, interview: 1500, synth: 4000, rewrite: 2500,
  // Video: the storyboard (one picture) plus what is said and on screen. Audio: what is said, no picture.
  judgeVideo: 5000, judgeAudio: 2800,
  // The expert critique of each ad; with a picture (image or storyboard) or a transcript and measurements it costs more.
  critique: 2600, critiqueMedia: 5200,
} as const;
/** The estimate is a ceiling: a normal run should finish well under it. */
export const SAFETY = 1.3;

/**
 * Upper estimate of an Ad test's LLM calls and tokens, for the shared research layer to price and show as
 * "up to N credits" before the run. `plan` is the run as approved (focus group size, rounds, interviews); without it,
 * the inputs' own numbers are used.
 */
export function estimateAdTest(inputs: AdTestInputs, plan: Partial<PlanShape> = {}): { llmCalls: number; tokens: number } {
  const p = plan.personas ?? inputs.personaCount;
  const rounds = plan.rounds ?? inputs.rounds;
  const ads = inputs.ads.length;
  const count = (f: string) => inputs.ads.filter((a) => a.format === f).length;
  const images = count("image"), videos = count("video"), audios = count("audio");
  const groups = Math.ceil(p / inputs.groupSize);
  const interviews = (plan.interviews ?? Math.min(5, Math.max(1, Math.ceil(p / 10)))) * Math.max(3, plan.questions ?? inputs.questions.length);
  const top = Math.min(3, ads);

  const calls = {
    setup: p, judge: p * (ads - images - videos - audios), judgeImage: p * images, judgeVideo: p * videos, judgeAudio: p * audios,
    recall: p, discuss: groups * rounds * inputs.groupSize, rank: p,
    adversarial: top, critique: ads - images - videos - audios, critiqueMedia: images + videos + audios, interview: interviews, synth: 1, rewrite: top,
  };
  const llmCalls = Object.values(calls).reduce((a, b) => a + b, 0);
  const raw = (Object.keys(calls) as (keyof typeof calls)[]).reduce((sum, k) => sum + calls[k] * TOKENS[k], 0);
  return { llmCalls, tokens: Math.ceil((raw * SAFETY) / 1000) * 1000 };
}

/** The Ad test's plug-in to the shared research layer: its estimate, focus group size and rounds. */
registerModelProfile("ad_test", { estimate: (i, plan) => estimateAdTest(i as AdTestInputs, plan), panel: { min: 10, max: 50 }, maxRounds: 3 });
