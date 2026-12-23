/**
 * What every part of an experiment shares: limits, plain messages, the transaction helpers, job timing for tests and
 * the audit shape of an experiment. Split out of the research module's index.ts (review 2026-12-20, finding F-102).
 */
import "server-only";
import { z } from "zod";
import { EXPERIMENT_PARTS, partRefusal, type Actor } from "@/platform/identity";
import { assertWritable } from "@/platform/billing";
import { researchSettings, type ResearchSettings } from "@/platform/admin";
import { withPlatform, SYSTEM_USER_ID } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { mediaConf } from "../media/client";
import * as R from "../repo";
import { experimentsThisMonth, modelPaused, planLimitsFor, type PlanLimits } from "../limits";
import { modelName } from "../models";
import { CreateExperimentSchema, STATUS_LABELS, type ExperimentStatus, type ModelType, type Status } from "../types";
import { refuse, type Ctx } from "../tx";

/**
 * Whether uploaded files can be looked at and listened to right now (the media service is set up). When it isn't,
 * video and sound ads can't be tested, and pictures, video or sound added to an Idea or Reaction test aren't used.
 */
export const mediaAnalysisOn = (): boolean => mediaConf() !== null;
/** Shown when an ad test includes video or sound, which the engines can't take yet. */
export const NO_AV_ADS = "Video and sound ads can’t be tested yet. Use an image ad or a video script instead.";
/** The caller's IP and user agent, for the audit log. */
export type Meta = { ip: string; userAgent: string };
/** One experiment in lists: model, brief preview, status and credits. */
export type ExperimentSummary = {
  id: string; modelType: ModelType; modelName: string; briefPreview: string; status: Status; statusLabel: string; percent: number;
  createdBy: string; createdAt: Date; finishedAt: Date | null; studyId: string | null;
};

/** Runs going at once per business. Keeps one business from filling the engines. */
export const MAX_ACTIVE = 3;
/** New experiments per business per hour. */
export const HOURLY_LIMIT = 30;
/** Tries per job before the run is failed. */
export const MAX_ATTEMPTS = 5;
/** A run still going after this long is stopped on the engine and failed. */
export const MAX_RUN_MS = 2 * 3600_000;
/** The price book operation research tokens are charged under. */
export const TOKEN_OP = "research_tokens";
/** Price of research tokens when the price book has none yet: credits and our cost per 1,000 tokens. */
export const FALLBACK_TOKEN_PRICE = { credits: 1, cost: 0.006 };
const DEFAULT_TIMING = { pollMs: 15_000, retryMs: 30_000 };
/** How long the job runner waits between polls and retries; tests shorten it with setJobTimingForTests. */
export let timing = DEFAULT_TIMING;
/** Tests only: no waiting between polls and retries (null puts the normal timing back). */
export function setJobTimingForTests(t: { pollMs: number; retryMs: number } | null) { timing = t ?? DEFAULT_TIMING; }
/** When set (tests only), the job runner claims jobs of these businesses only. */
export let jobTenants: string[] | null = null;
/** Tests only: claim jobs of these businesses only, so test files sharing one database don't run each other's jobs. */
export function setJobTenantsForTests(ids: string[] | null) { jobTenants = ids; }

/** The plain message when an experiment isn't this business's, so nobody learns another business's ids exist. */
export const NOT_FOUND = "That experiment doesn’t exist.";
/** The engine behind a model is turned off by the platform. Never names the engine. */
export const PAUSED = (t: ModelType) => `The ${modelName(t)} model is paused for maintenance. Your draft is saved; try again later.`;
/** The plain message when a persona isn't in this business's library. */
export const NO_PERSONA = "That persona isn’t in your library.";
/** Shown when the engine reports a failed run. */
export const FAILED = "The research run couldn’t finish. Try running it again.";
/** Shown when the engine's result is missing parts the protocol requires. */
export const INCOMPLETE = "The research run came back incomplete. Try running it again.";
/** Shown when a run passed MAX_RUN_MS and was stopped. */
export const TOO_LONG = "The research run took too long and was stopped. Try running it again.";
/** Shown when gathering evidence or drafting personas failed. */
export const PREP_FAILED = "We couldn’t gather evidence or build personas for this experiment. Try preparing it again.";

/** The status line the screens poll: stage, label, percent and any error. */
export const statusOf = (e: R.Experiment): ExperimentStatus => ({ status: e.status, label: STATUS_LABELS[e.status], percent: e.percent, error: e.error, updatedAt: e.updatedAt });
/** This business's experiment, or the plain not-found refusal; `lock` takes a row lock for a change. */
export const mustGet = async (c: Ctx, id: string, lock = false) => (await R.get(c.q, c.tenantId, id, lock)) ?? refuse(NOT_FOUND);
/** Refuses paid work once a business is read-only after its grace period (owners see their own message). */
export const writable = (c: Ctx) => assertWritable(c.q, c.tenantId, c.actor.role === "owner" ? "owner" : "team");
/** Runs as the system in a platform transaction, for the job runner and platform settings. */
export const asPlatform = <T>(fn: (q: Queryable) => Promise<T>) => withPlatform({ userId: SYSTEM_USER_ID }, fn);
/** The platform's research settings (prepare fee, plan caps), read fresh each time. */
export const settings = () => asPlatform((q) => researchSettings(q));

/**
 * The checks before `n` new experiments of one kind are set up, whichever way they start: the wizard, a follow-up, a
 * rerun or a desired-outcome round. One place, because the last three used to skip the paused-model check and the plan's
 * monthly limit although their experiments counted towards it. Returns the plan's limits for the caller's own checks.
 */
export async function newExperimentsAllowed(c: Pick<Ctx, "q" | "tenantId">, actor: Actor, modelType: ModelType, n: number, s: ResearchSettings): Promise<PlanLimits> {
  if ((await R.createdSince(c.q, c.tenantId, new Date(Date.now() - 3600_000))) + n > HOURLY_LIMIT)
    refuse(`Your business can set up ${HOURLY_LIMIT} experiments an hour and this would go over. Try again later.`);
  if (await modelPaused(c.q, modelType)) refuse(PAUSED(modelType));
  kindOn(actor, modelType);
  const limits = await planLimitsFor(c.q, c.tenantId, s);
  const left = Math.max(0, limits.maxExperimentsMonth - (await experimentsThisMonth(c.q, c.tenantId)));
  if (n > left) refuse(`Your plan includes ${limits.maxExperimentsMonth} experiments a month, and ${left ? `you have ${left} left this month. Try fewer` : "you've used them all this month"}. They reset on the 1st, or change plan in Billing.`);
  return limits;
}

/** Counts only: what was set up, never the business's words or prices. */
export function auditShape(p: z.output<typeof CreateExperimentSchema>): Record<string, string | number> {
  if (p.modelType === "idea_test")
    return { modelType: p.modelType, personaCount: p.inputs.personaCount, rounds: p.inputs.rounds, market: p.inputs.market, pricePoints: p.inputs.pricing.pricePoints.length,
      alternatives: p.inputs.alternatives.length, features: p.inputs.features.length, horizonMonths: p.inputs.horizonMonths, competitors: p.competitors.length };
  if (p.modelType === "ad_test")
    return { modelType: p.modelType, personaCount: p.inputs.personaCount, rounds: p.inputs.rounds, ads: p.inputs.ads.length,
      images: p.inputs.ads.filter((x) => x.format === "image").length, competitors: p.competitors.length };
  // Sizes only, never the business's words: seed documents, briefs and market names stay out of the audit log.
  if (p.modelType === "reaction")
    return { modelType: p.modelType, announcementType: p.inputs.announcementType, stakeholders: p.inputs.stakeholders.length, seedDocuments: p.inputs.seedDocuments.length,
      seedCharacters: p.inputs.seedDocuments.reduce((n, d) => n + d.text.length, 0), rounds: p.inputs.rounds, personaCount: p.inputs.personaCount, competitors: p.competitors.length };
  if (p.modelType === "market")
    return { modelType: p.modelType, markets: p.inputs.markets.length, horizonMonths: p.inputs.horizonMonths, personaCount: p.inputs.personaCount, competitors: p.competitors.length };
  return { modelType: p.modelType, personaCount: p.inputs.personaCount, rounds: p.inputs.rounds, options: p.inputs.options.length, competitors: p.competitors.length };
}

/** Refuses a kind of test that someone above this person switched off (platform/identity/parts.ts). */
export function kindOn(actor: Actor, model: string): void {
  const part = EXPERIMENT_PARTS[model as keyof typeof EXPERIMENT_PARTS];   // the buyer panel has no switch of its own
  const no = part && partRefusal(actor, part);
  if (no) refuse(no);
}
