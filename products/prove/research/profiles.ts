/**
 * What each research model tells the shared layer about itself: how to estimate a run's work before it starts, how big
 * a focus group it accepts, and how many discussion rounds. Model threads (Ad test, Idea test, Reaction, Market) register
 * their own profile with registerModelProfile; the four current models use the default below.
 *
 * Estimates are ceilings: the engine is stopped at the estimated tokens, so a business never pays more than it accepted.
 */
import { MODEL_TYPES, PROTOCOL, type ExperimentInputs, type Inputs, type ModelType } from "./types";

/** The run as it will happen: who is in the focus group and how the protocol is set. */
export type PlanShape = { personas: number; groups: number; rounds: number; interviews: number; questions: number; options: number; evidence: number };
/** Estimated model calls and tokens for a run. */
export type WorkEstimate = { llmCalls: number; tokens: number };
/** How the research layer estimates a model's cost and sizes its focus group. */
export type ModelProfile = {
  /** inputs are as the business entered them (a model with its own inputs, like the Idea test, reads its own shape). */
  estimate: (inputs: ExperimentInputs, plan: PlanShape) => WorkEstimate;
  /**
   * Focus group size the model accepts. step: the size must be a multiple of it (B2B buying groups of 3, say); a model
   * whose step depends on its inputs (the Idea test: threes for B2B only) gives a function of them.
   */
  panel: { min: number; max: number; step?: number | ((inputs: ExperimentInputs) => number) };
  maxRounds: number;
};

/** Head-room on every estimate, so a normal run finishes under it. */
export const SAFETY_MARGIN = 1.25;

/**
 * Token sizes per call (estimates; tune from real runs in the console): each persona judges each option alone, speaks
 * once per discussion round, the critic challenges and the leaders answer, interviews take three questions each, and
 * synthesis reads it all.
 */
export const TOKENS = { individual: 1800, discussion: 2500, critic: 3000, interview: 1500, synthesis: 8000, evidence: 120 } as const;

/** The default cost estimate from personas, options and rounds. */
export function defaultEstimate(_inputs: ExperimentInputs, p: PlanShape): WorkEstimate {
  const options = Math.max(1, p.options);
  const calls = {
    individual: p.personas * options,
    discussion: p.personas * p.rounds,
    critic: 2 + options,
    interview: p.interviews * Math.max(3, p.questions),
    synthesis: 2,
  };
  const raw = calls.individual * TOKENS.individual + calls.discussion * TOKENS.discussion + calls.critic * TOKENS.critic
    + calls.interview * TOKENS.interview + calls.synthesis * (TOKENS.synthesis + p.evidence * TOKENS.evidence);
  const llmCalls = Object.values(calls).reduce((a, b) => a + b, 0);
  return { llmCalls, tokens: Math.ceil((raw * SAFETY_MARGIN) / 1000) * 1000 };
}

/** The profile for models that don't register their own. */
export const DEFAULT_PROFILE: ModelProfile = { estimate: defaultEstimate, panel: { min: 5, max: 200 }, maxRounds: 5 };

const profiles = new Map<string, ModelProfile>(MODEL_TYPES.map((m) => [m, DEFAULT_PROFILE]));

/** Registers a model's profile. Models call this once at import time. */
export function registerModelProfile(modelType: string, p: ModelProfile): void {
  if (!/^[a-z_]{2,40}$/.test(modelType)) throw new Error("A model type is lowercase, like buyer_panel");
  if (p.panel.min < 1 || p.panel.max < p.panel.min || (typeof p.panel.step === "number" && p.panel.step < 1)) throw new Error("Panel limits are the wrong way round");
  profiles.set(modelType, p);
}
/** A model's profile, or the default. */
export const profileFor = (m: ModelType | string): ModelProfile => profiles.get(m) ?? DEFAULT_PROFILE;

/** How many personas are interviewed: one in ten, at least one and at most five. */
export const interviewsFor = (personas: number) => Math.min(5, Math.max(1, Math.ceil(personas / 10)));

/** Discussion groups of about five. */
export const groupsFor = (personas: number) => Math.max(1, Math.ceil(personas / 5));

/** The run protocol for given inputs and focus group size. */
export const protocolFor = (inputs: Inputs, personas: number) => ({
  stages: PROTOCOL, rounds: inputs.rounds, interviews: interviewsFor(personas), questions: inputs.questions,
});

/** The size step for this model and these inputs (1 when there is none). */
export function stepFor(m: ModelType | string, inputs?: ExperimentInputs): number {
  const { step } = profileFor(m).panel;
  const n = typeof step === "function" ? (inputs ? step(inputs) : 1) : (step ?? 1);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

/** Why a focus group of this size can't run with this model, or null when it can. */
export function panelProblem(m: ModelType | string, size: number, inputs?: ExperimentInputs): string | null {
  const { panel } = profileFor(m);
  const step = stepFor(m, inputs);
  if (size < panel.min) return `This research needs at least ${panel.min} personas in the focus group.`;
  if (size > panel.max) return `This research takes up to ${panel.max} personas in the focus group.`;
  if (step > 1 && size % step !== 0) return `This research needs the focus group in multiples of ${step}.`;
  return null;
}

/** One step of the discussion guide, as the approver sees it. */
export type GuideStep = { step: string; detail: string; questions?: string[] };
/**
 * The moderator guide for this run, in the order a real focus group follows (warm-up, independent answers, discussion,
 * challenge, interviews, wrap-up). Research buyers sign off on the guide as well as the people, so the approver sees it
 * before approving the group (docs/industry/research/RULES.md, IND-013). Mirrors protocolFor: same rounds, interviews and
 * questions.
 */
export function discussionGuide(inputs: { rounds: number; questions: string[] }, personas: number): GuideStep[] {
  const interviews = interviewsFor(personas);
  const own = inputs.questions.filter(Boolean);
  return [
    { step: "Warm-up", detail: "Each person is introduced to your offer as a buyer would meet it, with nothing about what others think." },
    { step: "On their own first", detail: "Everyone gives their reaction and how likely they are to buy before hearing anyone else. The headline uses these answers." },
    { step: "Group discussion", detail: `${inputs.rounds} round${inputs.rounds === 1 ? "" : "s"} of talking it over in groups of about five. The speaking order changes every round so no one always sets the tone.` },
    { step: "Challenge", detail: "A critic pushes back on the leading view, and the people who led answer it." },
    own.length
      ? { step: "Interviews", detail: `${interviews} ${interviews === 1 ? "person is" : "people are"} interviewed one to one, with your questions:`, questions: own }
      : { step: "Interviews", detail: `${interviews} ${interviews === 1 ? "person is" : "people are"} interviewed one to one with the standard questions (what would make them buy, what would stop them).` },
    { step: "Wrap-up", detail: "Final answers, the reasons behind them, and what changed anyone’s mind." },
  ];
}
