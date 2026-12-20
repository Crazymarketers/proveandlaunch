/**
 * A ceiling on what an Idea test run costs in LLM calls and tokens, worked out before the run from its inputs alone.
 * The shared research layer prices it in credits, adds evidence and persona costs, and caps the engine at these tokens,
 * so a business never pays more than the estimate it accepted. Pure: same inputs, same answer.
 *
 * The per-call token figures are first guesses, to be calibrated on the first local-model run.
 */
import { PANEL, isIdeaTestInputs, type IdeaTestInputs } from "./inputs";
import type { ModelProfile, PlanShape, WorkEstimate } from "../../profiles";
import type { ExperimentInputs } from "../../types";

const TOKENS = { question: 900, meetingTurn: 1800, challengeTurn: 1500, retentionStep: 1000, interview: 1500, synthesis: 8000, evidence: 120 } as const;
const MARGIN = 1.3;
/** Share of personas assumed to say yes, for the stages only buyers go through. A ceiling, so on the high side. */
const BUYER_SHARE = 0.7;
const B2C_GROUP = 5;

/** Retention is checked at months 1, 3, 6 and 12, up to the horizon. */
export const horizonSteps = (h: 3 | 6 | 12): number[] => [1, 3, 6, 12].filter((m) => m <= h);

/** Fixed questions each persona answers on its own: demand (3), the four price questions, one per price point, pricing model,
 * switching (3), adoption (2), plus feature ranking when features are given. */
export const questionCount = (i: IdeaTestInputs) => 3 + 4 + i.pricing.pricePoints.length + 1 + 3 + 2 + (i.features.length ? 1 : 0);

/** How many people are interviewed when no run plan says: one in ten, at least one and at most five (the layer's rule). */
const interviewsFor = (p: number) => Math.min(5, Math.max(1, Math.ceil(p / 10)));

/**
 * The run as the shared layer will start it: the approved focus group's size, the discussion rounds, the interviews and
 * their questions, and the evidence the personas read. Without a plan, the inputs' own settings.
 */
export function estimateIdeaTest(inputs: ExperimentInputs, plan: Partial<PlanShape> = {}): WorkEstimate {
  if (!isIdeaTestInputs(inputs)) throw new Error("An Idea test needs its own inputs");
  const i = inputs;
  const p = plan.personas ?? i.personaCount;
  const rounds = plan.rounds ?? i.rounds;
  const interviews = plan.interviews ?? interviewsFor(p);
  const asked = Math.max(1, plan.questions ?? i.questions.length);
  const buyers = Math.ceil(p * BUYER_SHARE);
  // B2B: one meeting per account of three, each round all three speak, then three votes, a condition and a sign-off price.
  // B2C: groups of five, each round all five speak, then each gives a final answer.
  const meetingTurns = i.market === "b2b" ? Math.ceil(p / 3) * (3 * rounds + 5) : Math.ceil(p / B2C_GROUP) * (B2C_GROUP * rounds + B2C_GROUP);
  const parts = {
    question: p * questionCount(i),
    meetingTurn: meetingTurns,
    challengeTurn: buyers * 2, // the reply to the sceptic, and the answer after it
    retentionStep: buyers * horizonSteps(i.horizonMonths).length,
    interview: interviews * asked,
    synthesis: 1,
  };
  const llmCalls = Object.values(parts).reduce((a, b) => a + b, 0);
  // Every persona reads the evidence once with its instructions; synthesis reads only figures and quotes.
  const raw = (Object.keys(parts) as (keyof typeof parts)[]).reduce((t, k) => t + parts[k] * TOKENS[k], 0) + p * (plan.evidence ?? 0) * TOKENS.evidence;
  return { llmCalls, tokens: Math.ceil((raw * MARGIN) / 1000) * 1000 };
}

/** What the shared research layer needs to know about this model: its estimate and its panel limits. */
export const IDEA_TEST_PROFILE = {
  estimate: estimateIdeaTest,
  panel: { min: PANEL.min, max: PANEL.max, step: (i: ExperimentInputs) => (isIdeaTestInputs(i) && i.market === "b2b" ? PANEL.b2bGroup : 1) },
  maxRounds: 3,
} satisfies ModelProfile;
