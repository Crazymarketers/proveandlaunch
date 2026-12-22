/**
 * The research module and its shared research layer: a business runs a brief past one of the research models and gets
 * back one standard ResearchResult, whichever engine ran it.
 *
 * The flow, the same for every model:
 *   createExperiment (draft) → prepare (evidence gathered, personas drafted: awaiting_approval) → a person edits and
 *   approves the focus group → estimateCost → run with the accepted estimate (credits held) → the engine runs the
 *   protocol → the result is checked (protocol, citations), stored, saved as a prediction, compared with other models,
 *   and the unused credits returned.
 *
 * - The business always comes from the signed-in person, every call is checked on the server (research.workspace to view
 *   and prepare, and to run within budget; research.approve to change and approve a focus group), and runs inside that business's
 *   row-level security. Nothing from one business is ever read for another's run.
 * - Engines are only called by the background job, never while a request waits; their answers are checked before
 *   anything is stored, their error text is never shown, and which engine ran is only shown in the super admin console.
 * - Preparing, creating or running an experiment needs the person's acceptance of the current AI simulation disclaimer (modules/disclaimer).
 */
import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import { assertCan, EXPERIMENT_PARTS, partRefusal, type Actor } from "@/modules/identity";
import { checkRunBudget, onApproved, recordResearchSpend, submitForApproval } from "@/modules/marketing";
import { assertWritable, ReadOnlyAccount } from "@/modules/billing";
import * as Ledger from "@/modules/billing";
import { priceBook } from "@/modules/admin";
import { capFor, researchSettings, type ResearchSettings } from "@/modules/admin";
import { getTenant } from "@/modules/identity";
import { audienceFacts } from "@/modules/sales";
import { withPlatform, withSystem, withTenant, SYSTEM_USER_ID } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { registerConsumer } from "@/shared/events/consume";
import { assertCurrentConsent } from "@/modules/disclaimer";
import { EngineNotConfigured, EngineNotFound, type EngineRef } from "./contract";
import { loadFigures, priceInUsd } from "./figures";
import { checkAgainstInputs, traceMarket, withEnteredPrice } from "./checks";
import { marketContext } from "./reaction-market";
import { engineByKey, engineFor, engineKeyFor } from "./engine";
import "./ad-test"; // registers the Ad test profile with the shared layer
import { ImageRefused, assetsBelong, purgeExpiredAdImages, storeAdImage, touchAssets } from "./ad-images";
import { mediaBelongs, mediaReadiness, touchMedia } from "./media/store";
import { mediaConf } from "./media/client";
import "./media/evidence-source"; // registers what was seen and heard in the business's files as evidence
import { gather, sourceLabel } from "./evidence";
import { fitNote, understand, viewUseCase, type UseCase, type UseCaseView } from "./use-case";
import { listen, placesText, THEME_LABELS, type DiscussionSummary } from "./discussions";
import { MAX_EVIDENCE, type EvidenceDraft } from "./evidence";
import { PLACE_LABELS } from "@/modules/integrations";
import { personaWriter, segmentsFor, spread, withGrounding, type StoredEvidence } from "./personas";
import { liveWriter } from "./persona-live";
import { planPanel, KIND_LABELS, type PanelPlan } from "./panel-plan";
import { localPulse, LOCAL_THEME_LABELS, type LocalContext } from "./local";
import { discussionGuide, groupsFor, panelProblem, profileFor, protocolFor, stepFor, type GuideStep, type PlanShape } from "./profiles";
import "./models/idea-test/profile"; // registers the Idea test profile with the shared layer
import { checkTranscript, traceClaims } from "./protocol";
import { compare as compareFindings, predictionOf } from "./validation";
import * as R from "./repo";
import * as L from "./layer-repo";
import { raiseAlert } from "@/modules/admin";
import { researchCredits } from "@/modules/billing";
import { experimentsThisMonth, modelPaused, monthStart, planLimitsFor, type PlanLimits } from "./limits";
import { modelByKey, modelName, RESEARCH_MODELS } from "./models";
import { MODEL_TYPES, STAGES, STATUSES } from "./types";
import {
  CreateExperimentSchema, MODEL_LABELS, mediaIdsOf, panelView, PERSONA_PROFILE_FIELDS, PersonaFieldsSchema, PersonaProfileSchema, STATUS_LABELS, businessView, isActive, isFinal, statusOrder, validateResult,
  type BusinessResult, type ExperimentStatus, type MarketInputs, type ModelType, type Persona, type PersonaRecord, type ResearchResult, type RunPlan, type Status,
} from "./types";

export * from "./types";
export { simulatedClaimsIn, SIMULATED_CLAIM_MESSAGE, type SimulatedClaim } from "./claims";
export { registerModelProfile, type ModelProfile, type PlanShape, type WorkEstimate } from "./profiles";
export { registerEvidenceSource, type EvidenceSource, type EvidenceDraft } from "./evidence";
export { type Result } from "./tx";
export { type UseCase, type UseCaseView } from "./use-case";
export { startMediaUpload, putMediaPart, completeMediaUpload, deleteMediaAsset, listMediaAssets, purgeMedia } from "./media/actions";
export { runMediaJobs, mediaEvidenceFor, type BusinessEvidence } from "./media/analysis";
export { experimentActivity, type Activity, type ActivityStep, type ActivityFile, type ActivityLine } from "./activity";

/**
 * Whether uploaded files can be looked at and listened to right now (the media service is set up). When it isn't,
 * video and sound ads can't be tested, and pictures, video or sound added to an Idea or Reaction test aren't used.
 */
export const mediaAnalysisOn = (): boolean => mediaConf() !== null;
const NO_AV_ADS = "Video and sound ads can’t be tested yet. Use an image ad or a video script instead.";
export { mediaSummaryFor, type MediaSummary } from "./media/evidence-source";
export { type MediaAsset, type MediaStatus } from "./media/store";
export { MEDIA_KINDS, MEDIA_LIMITS, ACCEPTED_LABELS, BUSINESS_MEDIA_QUOTA, type MediaKind, type MediaMime } from "./media/formats";
export { startBrief, updateBrief, addTextTurn, addSpokenTurn, suggestBrief, briefFor, listBriefs, setBriefField, briefPrefill, type BriefView } from "./brief/actions";
export { runBriefJobs } from "./brief/jobs";
export { autofillBrief } from "./brief/autofill";
export { readTypedBrief, READ_LABELS, type BriefRead } from "./brief/read-brief";
export { BRIEF_FIELDS, FIELD_LABELS, type BriefField } from "./brief/fields";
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
/** Price of research tokens when the price book has none yet: credits per 1,000 tokens. */
export const TOKEN_OP = "research_tokens";
const FALLBACK_TOKEN_PRICE = { credits: 1, cost: 0.006 };
const DEFAULT_TIMING = { pollMs: 15_000, retryMs: 30_000 };
let timing = DEFAULT_TIMING;
/** Tests only: no waiting between polls and retries (null puts the normal timing back). */
export function setJobTimingForTests(t: { pollMs: number; retryMs: number } | null) { timing = t ?? DEFAULT_TIMING; }
let jobTenants: string[] | null = null;
/** Tests only: claim jobs of these businesses only, so test files sharing one database don't run each other's jobs. */
export function setJobTenantsForTests(ids: string[] | null) { jobTenants = ids; }

const NOT_FOUND = "That experiment doesn’t exist.";
/** The engine behind a model is turned off by the platform. Never names the engine. */
const PAUSED = (t: ModelType) => `The ${modelName(t)} model is paused for maintenance. Your draft is saved; try again later.`;
const NO_PERSONA = "That persona isn’t in your library.";
const FAILED = "The research run couldn’t finish. Try running it again.";
const INCOMPLETE = "The research run came back incomplete. Try running it again.";
const TOO_LONG = "The research run took too long and was stopped. Try running it again.";
const PREP_FAILED = "We couldn’t gather evidence or build personas for this experiment. Try preparing it again.";

import { tx, refuse, ok, Refusal, assertStorageReady, type Ctx, type Result } from "./tx";
import { answerChat, failChat } from "./chat";
const statusOf = (e: R.Experiment): ExperimentStatus => ({ status: e.status, label: STATUS_LABELS[e.status], percent: e.percent, error: e.error, updatedAt: e.updatedAt });
const mustGet = async (c: Ctx, id: string, lock = false) => (await R.get(c.q, c.tenantId, id, lock)) ?? refuse(NOT_FOUND);
const writable = (c: Ctx) => assertWritable(c.q, c.tenantId, c.actor.role === "owner" ? "owner" : "team");
const asPlatform = <T>(fn: (q: Queryable) => Promise<T>) => withPlatform({ userId: SYSTEM_USER_ID }, fn);
const settings = () => asPlatform((q) => researchSettings(q));

/** Counts only: what was set up, never the business's words or prices. */
function auditShape(p: z.output<typeof CreateExperimentSchema>): Record<string, string | number> {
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

// ---------- Experiments ----------

/** Refuses a kind of test that someone above this person switched off (modules/identity/parts.ts). */
export function kindOn(actor: Actor, model: string): void {
  const part = EXPERIMENT_PARTS[model as keyof typeof EXPERIMENT_PARTS];   // the buyer panel has no switch of its own
  const no = part && partRefusal(actor, part);
  if (no) refuse(no);
}

/** Saves a new experiment as a draft. Nothing is gathered or run until prepare(). Returns our experiment id. */
export async function createExperiment(actor: Actor, meta: Meta, input: z.input<typeof CreateExperimentSchema>): Promise<Result<{ experimentId: string }>> {
  const s = await settings();
  return tx(actor, async (c) => {
    const p = CreateExperimentSchema.parse(input);
    await assertCurrentConsent(c.q, c.tenantId, c.userId);
    await writable(c);
    if ((await R.createdSince(c.q, c.tenantId, new Date(Date.now() - 3600_000))) >= HOURLY_LIMIT)
      refuse(`Your business has set up ${HOURLY_LIMIT} experiments in the last hour. Try again later.`);
    if (await modelPaused(c.q, p.modelType)) refuse(PAUSED(p.modelType));
    kindOn(actor, p.modelType);
    const limits = await planLimitsFor(c.q, c.tenantId, s);
    if ((await experimentsThisMonth(c.q, c.tenantId)) >= limits.maxExperimentsMonth)
      refuse(`Your plan includes ${limits.maxExperimentsMonth} experiments a month, and you've used them all this month. They reset on the 1st, or change plan in Billing.`);
    if (p.modelType === "ad_test") {
      if (p.inputs.ads.length > limits.maxAdsPerTest) refuse(`Your plan allows up to ${limits.maxAdsPerTest} ads per Ad test.`, "inputs.ads");
      const ids = p.inputs.ads.flatMap((a) => (a.imageAssetId ? [a.imageAssetId] : []));
      if (!(await assetsBelong(c.q, c.tenantId, ids))) refuse("One of the images isn’t available. Upload it again.", "inputs.ads");
      await touchAssets(c.q, c.tenantId, ids);
      // Video and audio ads use the business's own files, of the right kind, not yet refused or deleted.
      const videos = p.inputs.ads.flatMap((a) => (a.format === "video" && a.mediaAssetId ? [a.mediaAssetId] : []));
      const sounds = p.inputs.ads.flatMap((a) => (a.format === "audio" && a.mediaAssetId ? [a.mediaAssetId] : []));
      if (videos.length + sounds.length > 0 && !mediaAnalysisOn()) refuse(NO_AV_ADS, "inputs.ads");
      if (!(await mediaBelongs(c.q, c.tenantId, videos, ["video"]))) refuse("One of the videos isn’t available. Upload it again.", "inputs.ads");
      if (!(await mediaBelongs(c.q, c.tenantId, sounds, ["audio"]))) refuse("One of the sound files isn’t available. Upload it again.", "inputs.ads");
      await touchMedia(c.q, c.tenantId, [...videos, ...sounds]);
    }
    if (p.modelType === "idea_test" || p.modelType === "reaction") {
      if (!(await mediaBelongs(c.q, c.tenantId, p.inputs.media))) refuse("One of the files isn’t available. Upload it again.", "inputs.media");
      await touchMedia(c.q, c.tenantId, p.inputs.media);
    }
    const id = await R.insert(c.q, c.tenantId, { createdBy: c.userId, modelType: p.modelType, brief: p.brief, audience: p.audience, inputs: p.inputs, studyId: p.studyId, competitors: p.competitors });
    // The brief and audience are the business's own words: kept out of the audit log and events.
    await audit(c.q, { action: "research.experiment_created", targetType: "research_experiment", targetId: id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: auditShape(p) });
    await publish(c.q, { type: "research.experiment_created", payload: { experimentId: id, modelType: p.modelType } });
    return ok({ experimentId: id }, "Experiment saved");
  });
}

/**
 * Uploads one ad image (PNG, JPEG or WebP, up to 1.5 MB) for an Ad test and returns its id, to put on the ad as
 * imageAssetId. The file type is read from the bytes; the file name is never stored or logged.
 */
export function uploadAdImage(actor: Actor, meta: Meta, file: { bytes: Uint8Array }): Promise<Result<{ assetId: string; mime: string; bytes: number }>> {
  return tx(actor, async (c) => {
    await writable(c);
    assertStorageReady("ad image upload"); // a setup gap, not the person's fault: say so plainly
    let a;
    try { a = await storeAdImage(c.q, { tenantId: c.tenantId, userId: c.userId, bytes: file.bytes }); }
    catch (e) { if (e instanceof ImageRefused) refuse(e.message, "image"); throw e; }
    await audit(c.q, { action: "research.ad_asset_uploaded", targetType: "research_ad_asset", targetId: a!.assetId, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { mime: a!.mime, bytes: a!.bytes } });
    return ok(a!, "Image uploaded");
  });
}

/** Scheduled job: deletes raw public posts gathered for experiments once they are 30 days old. Summaries and personas stay. */
export function purgeDiscussions(): Promise<number> {
  return asPlatform((q) => L.purgeExpiredDiscussion(q));
}

/** Scheduled: clears ad images past their 90-day keep-until date. */
export function purgeAdImages(): Promise<number> {
  return asPlatform((q) => purgeExpiredAdImages(q));
}

/**
 * Starts preparing: evidence is gathered and personas drafted in the background, then the focus group waits for approval.
 * The prepare fee (a platform setting, 0 by default) is charged here, whether or not the run is approved later.
 */
export async function prepare(actor: Actor, meta: Meta, experimentId: string): Promise<Result<ExperimentStatus>> {
  const s = await settings();
  return tx(actor, async (c) => {
    const e = await mustGet(c, experimentId, true);
    if (e.status !== "draft" && !(e.status === "failed" && !e.startedAt) && e.status !== "awaiting_approval")
      refuse(e.status === "preparing" ? "This experiment is already being prepared." : "This experiment has already been run. Copy it to prepare it again.");
    // Before the fee: preparing what can't be run afterwards would only waste credits.
    kindOn(actor, e.modelType);
    if (await modelPaused(c.q, e.modelType)) refuse(PAUSED(e.modelType));
    await assertCurrentConsent(c.q, c.tenantId, c.userId);
    await mediaReady(c, e.inputs);
    await writable(c);
    const fee = s.prepareFeeCredits;
    if (fee > 0) {
      if ((await Ledger.balance(c.q, c.tenantId)) < fee) refuse("Your business doesn’t have enough credits to prepare this research. Top up and try again.");
      await Ledger.addEntry(c.q, { tenantId: c.tenantId, delta: -fee, reason: "Research: evidence and personas", kind: "usage", actorUserId: c.userId, op: "research_prepare", units: 1 });
      await L.setPrepareFee(c.q, c.tenantId, e.id, fee);
    }
    await L.setStatus(c.q, c.tenantId, e.id, "preparing", ["draft", "failed", "awaiting_approval"]);
    await L.clearPrepareLog(c.q, c.tenantId, e.id);
    await R.enqueue(c.q, c.tenantId, { experimentId: e.id, operation: "prepare", maxAttempts: 3 });
    await audit(c.q, { action: "research.experiment_prepared", targetType: "research_experiment", targetId: e.id, ip: meta.ip, userAgent: meta.userAgent, metadata: { fee } });
    return ok(statusOf((await R.get(c.q, c.tenantId, e.id))!), "Gathering evidence and building personas");
  });
}

/** An experiment's status (research workspace permission). */
export function getStatus(actor: Actor, experimentId: string): Promise<Result<ExperimentStatus>> {
  return tx(actor, async (c) => ok(statusOf(await mustGet(c, experimentId))));
}

/**
 * What the person wrote for an experiment of their own business (brief, audience, inputs), so the wizard can start a new
 * experiment from it ("Start again with this brief") instead of making them type it all again. research.workspace.
 */
export function experimentForEditing(actor: Actor, experimentId: string): Promise<Result<{ modelType: ModelType; brief: string; audience: R.Experiment["audience"]; inputs: unknown }>> {
  return tx(actor, async (c) => {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(experimentId)) refuse(NOT_FOUND);
    const e = await mustGet(c, experimentId);
    return ok({ modelType: e.modelType, brief: e.brief, audience: e.audience, inputs: e.inputs });
  });
}

/** The standard result, without engine details. Every claim says whether it rests on evidence or is simulated opinion. */
export function getResults(actor: Actor, experimentId: string): Promise<Result<BusinessResult>> {
  return tx(actor, async (c) => {
    const e = await mustGet(c, experimentId);
    if (e.status !== "complete" || !e.result) refuse("This experiment hasn’t finished yet, so there are no results to show.");
    return ok(businessView(e.result!));
  });
}

/** "Run a follow-up": a new draft with the same brief, audience and inputs, linked to the finished one it came from. */
export function followUp(actor: Actor, meta: Meta, experimentId: string): Promise<Result<{ experimentId: string }>> {
  return tx(actor, async (c) => {
    const e = await mustGet(c, experimentId);
    if (e.status !== "complete") refuse("You can run a follow-up once this experiment has finished.");
    await assertWritable(c.q, c.tenantId, actor.role === "owner" ? "owner" : "team");
    await assertCurrentConsent(c.q, c.tenantId, c.userId);
    if ((await R.createdSince(c.q, c.tenantId, new Date(Date.now() - 3600_000))) >= HOURLY_LIMIT)
      refuse(`Your business has set up ${HOURLY_LIMIT} experiments in the last hour. Try again later.`);
    const id = await R.insert(c.q, c.tenantId, { createdBy: c.userId, modelType: e.modelType, brief: e.brief, audience: e.audience, inputs: e.inputs, competitors: e.competitors, parentId: e.id });
    await audit(c.q, { action: "research.experiment_created", targetType: "research_experiment", targetId: id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { modelType: e.modelType, followUpOf: e.id } });
    await publish(c.q, { type: "research.experiment_created", payload: { experimentId: id, modelType: e.modelType } });
    await publish(c.q, { type: "research.followup_created", payload: { experimentId: id, parentId: e.id } });
    return ok({ experimentId: id }, "Follow-up saved as a draft");
  });
}

/** Stops a queued or running experiment. The engine is told in the background; credits held for it are returned. */
export function cancel(actor: Actor, meta: Meta, experimentId: string): Promise<Result<ExperimentStatus>> {
  return tx(actor, async (c) => {
    const e = await mustGet(c, experimentId, true);
    if (isFinal(e.status)) refuse("This experiment has already finished, so there’s nothing to cancel.");
    if (e.status === "draft" || e.status === "awaiting_approval") refuse("This experiment hasn’t been started.");
    await R.finish(c.q, c.tenantId, e.id, { status: "cancelled" });
    await refundHeld(c.q, c.tenantId, e.id, "Research cancelled: credits returned");
    if (e.engineRef) await R.enqueue(c.q, c.tenantId, { experimentId: e.id, operation: "cancel", maxAttempts: 3 });
    await audit(c.q, { action: "research.experiment_cancelled", targetType: "research_experiment", targetId: e.id, ip: meta.ip, userAgent: meta.userAgent, metadata: { at: e.status } });
    await publish(c.q, { type: "research.experiment_cancelled", payload: { experimentId: e.id } });
    return ok(statusOf((await R.get(c.q, c.tenantId, e.id))!), "Research run cancelled");
  });
}

/** The business's experiments, newest first: for the research list screen. */
export function listExperiments(actor: Actor): Promise<Result<ExperimentSummary[]>> {
  return tx(actor, async (c) => ok((await R.list(c.q, c.tenantId)).map((e) => ({
    id: e.id, modelType: e.modelType, modelName: MODEL_LABELS[e.modelType]?.name ?? e.modelType, briefPreview: e.brief, status: e.status, statusLabel: STATUS_LABELS[e.status],
    percent: e.percent, createdBy: e.createdBy, createdAt: e.createdAt, finishedAt: e.finishedAt, studyId: e.studyId,
  }))));
}

// ---------- The research workspace screens ----------

/** The library's search and filters. */
export type LibraryFilter = { search?: string; model?: string; status?: string };
/** An experiment in the library, with its one-line verdict. */
export type LibraryRow = ExperimentSummary & { verdict: string | null };
/** The library: every experiment of the business, searchable by brief, filtered by model and status. */
export function library(actor: Actor, f: LibraryFilter): Promise<Result<LibraryRow[]>> {
  return tx(actor, async (c) => {
    const text = (f.search ?? "").replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, 100) || undefined;
    const modelType = MODEL_TYPES.find((m) => m === f.model) ?? modelByKey(f.model)?.modelType;
    const status = STATUSES.find((x) => x === f.status);
    return ok((await R.search(c.q, c.tenantId, { text, modelType, status })).map((e) => ({
      id: e.id, modelType: e.modelType, modelName: modelName(e.modelType), briefPreview: e.brief, status: e.status, statusLabel: STATUS_LABELS[e.status],
      percent: e.percent, createdBy: e.createdBy, createdAt: e.createdAt, finishedAt: e.finishedAt, studyId: e.studyId, verdict: e.verdict,
    })));
  });
}

/** Whether a protocol stage is done, running now or still to come. */
export type StageState = "done" | "now" | "next";
/** An experiment's live progress through each protocol stage. */
export type Progress = ExperimentStatus & { id: string; modelType: ModelType; modelName: string; briefPreview: string; stages: { key: string; label: string; state: StageState }[]; resultsReady: boolean };
/** Live progress through the run protocol: each stage done, current or still to come. */
export function progress(actor: Actor, experimentId: string): Promise<Result<Progress>> {
  return tx(actor, async (c) => {
    const e = await mustGet(c, experimentId);
    const at = statusOrder(e.status);
    const stages = STAGES.map((k) => {
      const i = statusOrder(k);
      const state: StageState = e.status === "complete" ? "done" : isActive(e.status) && e.status !== "queued" ? (i < at ? "done" : i === at ? "now" : "next") : "next";
      return { key: k, label: STATUS_LABELS[k], state };
    });
    return ok({ ...statusOf(e), id: e.id, modelType: e.modelType, modelName: modelName(e.modelType), briefPreview: e.brief.slice(0, 160), stages, resultsReady: e.status === "complete" });
  });
}

/** One experiment in the compare view. */
export type CompareRow = {
  id: string; modelName: string; briefPreview: string; finishedAt: Date | null; verdict: string; confidence: "low" | "medium" | "high";
  topOption: { label: string; score: number } | null; topObjection: string | null; bestSegment: string | null; topRecommendation: string | null; personas: number;
};
/** Two or three finished experiments side by side, the same fields for each. No engine, model id or cost. */
export function compare(actor: Actor, ids: string[]): Promise<Result<CompareRow[]>> {
  return tx(actor, async (c) => {
    const unique = [...new Set(ids)];
    if (ids.length < 2 || ids.length > 3 || unique.length !== ids.length) refuse("Pick two or three different experiments to compare.");
    const rows: CompareRow[] = [];
    for (const id of unique) {
      const e = await mustGet(c, id);
      if (e.status !== "complete" || !e.result) refuse("Only finished experiments can be compared.");
      const r = businessView(e.result!);
      const top = [...r.scores].sort((a, b) => b.score - a.score)[0];
      rows.push({
        id: e.id, modelName: modelName(e.modelType), briefPreview: e.brief.slice(0, 160), finishedAt: e.finishedAt, verdict: r.verdict, confidence: r.confidence.level,
        topOption: top ? { label: top.label, score: top.score } : null, topObjection: r.objections[0]?.label ?? null,
        bestSegment: r.segments.best[0]?.segment ?? null, topRecommendation: r.recommendations[0]?.change ?? null, personas: r.runMetadata.personaCount,
      });
    }
    return ok(rows);
  });
}

/** The plan's research limits and how many experiments ran this month. */
/** The plan's limits, this month's experiments, and whether files can be looked at (see mediaAnalysisOn). */
export type WorkspaceLimits = PlanLimits & { usedThisMonth: number; mediaAnalysis: boolean };
/** The plan's research limits and this month's experiments, for the wizard and the model picker. */
export async function workspaceLimits(actor: Actor): Promise<Result<WorkspaceLimits>> {
  const s = await settings();
  return tx(actor, async (c) => ok({ ...(await planLimitsFor(c.q, c.tenantId, s)), usedThisMonth: await experimentsThisMonth(c.q, c.tenantId), mediaAnalysis: mediaAnalysisOn() }));
}

/** The owner's research overview: counts, credits and recent experiments. */
export type OwnerOverview = {
  experimentsThisMonth: number; experimentsAllTime: number; creditsThisMonth: number; running: number;
  byModel: { name: string; question: string; count: number }[]; recent: ExperimentSummary[];
};
/** The owner's research overview: how much research ran and what it cost. Revenue influenced comes from the learning module's ownerSummary. */
export async function ownerOverview(actor: Actor): Promise<Result<OwnerOverview>> {
  assertCan(actor, "research.owner_summary", { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!;
  return withTenant({ tenantId, userId: actor.userId, role: "owner" }, async (q) => {
    const all = await R.search(q, tenantId, {}, 1000);
    const from = monthStart();
    const credits = await researchCredits(q, tenantId, from, new Date(Date.now() + 60_000));
    return ok({
      experimentsThisMonth: all.filter((e) => e.createdAt >= from).length, experimentsAllTime: all.length, creditsThisMonth: credits,
      running: all.filter((e) => isActive(e.status)).length,
      byModel: RESEARCH_MODELS.map((m) => ({ name: m.name, question: m.question, count: all.filter((e) => e.modelType === m.modelType).length })),
      recent: all.slice(0, 5).map((e) => ({ id: e.id, modelType: e.modelType, modelName: modelName(e.modelType), briefPreview: e.brief, status: e.status, statusLabel: STATUS_LABELS[e.status],
        percent: e.percent, createdBy: e.createdBy, createdAt: e.createdAt, finishedAt: e.finishedAt, studyId: e.studyId })),
    });
  });
}

// ---------- Evidence ----------

/** An evidence item as a business sees it (never the provider's name). */
export type EvidenceView = { ref: string; title: string; url: string | null; kind: StoredEvidence["kind"]; publishedAt: string | null; retrievedAt: string; snippet: string };

/** The evidence gathered for an experiment, with links and dates. The source's provider is never named. */
export function evidenceFor(actor: Actor, experimentId: string): Promise<Result<EvidenceView[]>> {
  return tx(actor, async (c) => {
    await mustGet(c, experimentId);
    return ok((await L.evidenceFor(c.q, c.tenantId, experimentId)).map((x) => ({ ref: x.ref, title: x.title, url: x.url, kind: x.kind, publishedAt: x.publishedAt, retrievedAt: x.retrievedAt, snippet: x.snippet })));
  });
}

// ---------- Personas and the focus group ----------

/** The proposed or approved focus group for an experiment. */
export type FocusGroupView = {
  experimentId: string; status: "proposed" | "approved"; approvedAt: Date | null;
  groups: { name: string; count: number }[];
  /** fitNote: set when the group may not be a buyer for this offer (use-case.ts fitNote). */
  personas: (Persona & { groupName: string; fitNote: string | null; voice: VoiceView | null })[];
  limits: { min: number; max: number; step: number | null; planMax: number; maxRounds: number };
  /** What we understood about the business, shown above the focus group. Null for experiments prepared before it existed. */
  useCase: UseCaseView | null;
  /** Where we listened and what we heard. Null for experiments prepared before listening existed. */
  discussion: DiscussionView | null;
  /** Who is in the room and why (panel-plan.ts). Null for experiments prepared before planning existed. */
  plan: PlanView | null;
  /** This month's local news in the business's country (local.ts). Null when none was read. */
  local: LocalView | null;
  /** The moderator guide the approver signs off with the people (profiles.ts discussionGuide). */
  guide: GuideStep[];
};
/** The planned mix as the screens show it: each group's part in the decision and why it's in the room. */
export type PlanView = { note: string | null; basisLabel: string; groups: { name: string; kind: string; kindLabel: string; why: string; count: number; suggested: boolean }[] };
/** The local news read, in business words: the country, what it keeps coming back to, and a few headlines with links. */
export type LocalView = { country: string; themes: string[]; headlines: { title: string; url: string; publishedAt: string | null }[] };

/** The planned mix as the screens show it. */
export function viewPlan(p: PanelPlan | null): PlanView | null {
  if (!p) return null;
  return { note: p.note, basisLabel: p.basis === "ai" ? "Planned by AI from your brief" : "Planned from your brief with simple rules",
    groups: p.groups.map((g) => ({ name: g.name, kind: g.kind, kindLabel: KIND_LABELS[g.kind] ?? "In the room", why: g.why, count: g.count, suggested: g.suggested })) };
}
/** The local news as the screens show it (null when there was no country or nothing was read). */
export function viewLocal(l: LocalContext | null): LocalView | null {
  if (!l?.country || !l.headlines.length) return null;
  return { country: l.country, themes: l.themes.map((t) => LOCAL_THEME_LABELS[t] ?? t), headlines: l.headlines.slice(0, 5).map((h) => ({ title: h.title, url: h.url, publishedAt: h.publishedAt })) };
}
/** The real voice a persona was written from: who they are, what they praise and criticise, and a few of their words. */
export type VoiceView = { label: string; share: number; praises: string[]; criticises: string[]; quotes: { text: string; url: string; place: string; publishedAt: string | null }[] };
/** Where we listened, in business words (never a platform or provider name). */
export type DiscussionView = {
  country: string | null; total: number; placesText: string; thin: boolean; basisLabel: string; voices: number;
  topThemes: string[]; failed: number;
};

/** The listening summary as the screens show it. */
export function viewDiscussion(d: DiscussionSummary | null): DiscussionView | null {
  if (!d) return null;
  const counts = new Map<string, number>();
  for (const v of d.voices) for (const t of v.themes) counts.set(t, (counts.get(t) ?? 0) + Math.max(1, Math.round(v.share * 100)));
  const topThemes = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t]) => THEME_LABELS[t as keyof typeof THEME_LABELS] ?? t);
  return { country: d.country, total: d.total, placesText: placesText(d.places), thin: d.thin, voices: d.voices.length, topThemes, failed: d.failed,
    basisLabel: d.basis === "ai" ? "Read by AI" : "Basic reading (keywords only)" };
}

async function planCap(c: { q: Queryable; tenantId: string }, s: ResearchSettings) {
  const t = await getTenant(c.q, c.tenantId);
  return capFor(s, t?.planKey ?? null);
}

/** The proposed (or approved) focus group: who is in it, in which group, and the evidence behind each persona. */
export async function focusGroupFor(actor: Actor, experimentId: string): Promise<Result<FocusGroupView>> {
  const s = await settings();
  return tx(actor, async (c) => {
    const e = await mustGet(c, experimentId);
    const g = (await L.focusGroup(c.q, c.tenantId, e.id)) ?? refuse("This experiment doesn’t have a focus group yet. Prepare it first.");
    return ok(await viewOf(c, e, g, s));
  });
}

async function viewOf(c: Ctx, e: R.Experiment, g: L.FocusGroupRow, s: ResearchSettings): Promise<FocusGroupView> {
  const uc = await L.storedUseCase(c.q, c.tenantId, e.id);
  const heard = await L.storedDiscussion(c.q, c.tenantId, e.id);
  const { plan, local } = await L.storedPlanAndLocal(c.q, c.tenantId, e.id);
  const quotes = heard && Object.keys(heard.personaVoices).length ? await L.voiceQuotes(c.q, c.tenantId, e.id) : new Map();
  const voiceOf = (personaId: string): VoiceView | null => {
    const k = heard?.personaVoices[personaId], v = k === undefined ? undefined : heard!.voices[k];
    return v ? { label: v.label, share: v.share, praises: v.praises, criticises: v.criticises, quotes: quotes.get(k!) ?? [] } : null;
  };
  const personas: FocusGroupView["personas"] = [];
  for (const m of g.members) { const p = await L.getPersona(c.q, c.tenantId, m.personaId); if (p) personas.push({ ...p, groupName: m.groupName, fitNote: fitNote(m.groupName, uc), voice: voiceOf(p.id) }); }
  const groups = new Map<string, number>();
  for (const p of personas) groups.set(p.groupName, (groups.get(p.groupName) ?? 0) + 1);
  const prof = profileFor(e.modelType), cap = await planCap(c, s);
  return {
    experimentId: e.id, status: g.status, approvedAt: g.approvedAt, groups: [...groups].map(([name, count]) => ({ name, count })), personas,
    limits: { min: prof.panel.min, max: Math.min(prof.panel.max, cap.maxPersonas), step: stepFor(e.modelType, e.inputs) > 1 ? stepFor(e.modelType, e.inputs) : null, planMax: cap.maxPersonas, maxRounds: Math.min(prof.maxRounds, cap.maxRounds) },
    useCase: viewUseCase(uc),
    discussion: viewDiscussion(heard),
    plan: viewPlan(plan),
    local: viewLocal(local),
    guide: discussionGuide(panelView(e.inputs), personas.length),
  };
}

/** The business's persona library (active personas), for reuse across experiments. */
export function listPersonas(actor: Actor): Promise<Result<Persona[]>> {
  return tx(actor, async (c) => ok(await L.activePersonas(c.q, c.tenantId)));
}

/** A focus group can only change while it waits for approval. Changing an approved group sends it back for approval. */
async function editableGroup(c: Ctx, experimentId: string) {
  const e = await mustGet(c, experimentId, true);
  if (e.status !== "awaiting_approval") refuse(e.status === "preparing" ? "The focus group is still being built." : "This focus group can’t be changed now.");
  const g = (await L.focusGroup(c.q, c.tenantId, e.id, true)) ?? refuse("This experiment doesn’t have a focus group yet. Prepare it first.");
  if (g.status === "approved") { await L.unapprove(c.q, c.tenantId, g.id); await L.saveEstimate(c.q, c.tenantId, e.id, null); }
  return { e, g };
}

// profile is overridden as optional: its default would otherwise fill in an empty profile on every edit and wipe the stored one.
const PersonaPatchSchema = PersonaFieldsSchema.omit({ segment: true }).partial().extend({ profile: PersonaProfileSchema.optional() }).strict();

/** Edits a persona in the library. Any focus group waiting for approval that includes it goes back for approval. */
export function updatePersona(actor: Actor, meta: Meta, personaId: string, patch: z.input<typeof PersonaPatchSchema>): Promise<Result<Persona>> {
  return tx(actor, async (c) => {
    if (!R.isId(personaId)) refuse(NO_PERSONA);
    const p = PersonaPatchSchema.parse(patch);
    const cur = (await L.getPersona(c.q, c.tenantId, personaId)) ?? refuse(NO_PERSONA);
    if (cur.status !== "active") refuse(NO_PERSONA);
    // A profile detail the person changes is theirs now, not a guess; and they can't mark something as a guess that wasn't.
    if (p.profile) {
      const before = cur.profile, after = p.profile;
      const changed = (k: (typeof PERSONA_PROFILE_FIELDS)[number]) => JSON.stringify(before[k]) !== JSON.stringify(after[k]);
      p.profile = { ...after, assumed: before.assumed.filter((k) => after.assumed.includes(k) && !changed(k)) };
    }
    await L.updatePersona(c.q, c.tenantId, personaId, { ...p, origin: cur.origin === "added" ? "added" : "edited" });
    for (const g of await L.groupsWithPersona(c.q, c.tenantId, personaId)) await L.unapprove(c.q, c.tenantId, g);
    await audit(c.q, { action: "research.persona_edited", targetType: "research_persona", targetId: personaId, ip: meta.ip, userAgent: meta.userAgent, metadata: { fields: Object.keys(p) } });
    return ok((await L.getPersona(c.q, c.tenantId, personaId))!, "Persona saved");
  }, "research.approve");
}

/**
 * Edits one person in an experiment's focus group, while it waits for approval: the name, role, age, place, income,
 * needs, habits and objections. The edit is saved to the business's library too (the person is marked "edited"), and a
 * group that was already approved goes back for approval, because what the engine receives has changed.
 */
export function editFocusGroupPersona(actor: Actor, meta: Meta, experimentId: string, personaId: string, patch: z.input<typeof PersonaPatchSchema>): Promise<Result<Persona>> {
  return tx(actor, async (c) => {
    if (!R.isId(personaId)) refuse(NO_PERSONA);
    const p = PersonaPatchSchema.parse(patch);
    if (!Object.keys(p).length) refuse("Change something before saving.");
    const { e, g } = await editableGroup(c, experimentId);
    if (!g.members.some((m) => m.personaId === personaId)) refuse("That persona isn’t in this focus group.");
    const cur = (await L.getPersona(c.q, c.tenantId, personaId)) ?? refuse(NO_PERSONA);
    if (cur.status !== "active") refuse(NO_PERSONA);
    // A profile detail the person changes is theirs now, not a guess; and they can't mark something as a guess that wasn't.
    if (p.profile) {
      const before = cur.profile, after = p.profile;
      const changed = (k: (typeof PERSONA_PROFILE_FIELDS)[number]) => JSON.stringify(before[k]) !== JSON.stringify(after[k]);
      p.profile = { ...after, assumed: before.assumed.filter((k) => after.assumed.includes(k) && !changed(k)) };
    }
    await L.updatePersona(c.q, c.tenantId, personaId, { ...p, origin: cur.origin === "added" ? "added" : "edited" });
    // Any other group waiting for approval that includes this person goes back for approval too.
    for (const other of await L.groupsWithPersona(c.q, c.tenantId, personaId)) await L.unapprove(c.q, c.tenantId, other);
    await audit(c.q, { action: "research.persona_edited", targetType: "research_persona", targetId: personaId, ip: meta.ip, userAgent: meta.userAgent, metadata: { fields: Object.keys(p), experimentId: e.id } });
    return ok((await L.getPersona(c.q, c.tenantId, personaId))!, "Person saved. Approve the focus group again when you’re ready.");
  }, "research.approve");
}

/**
 * Takes an approved focus group back to review so people can be edited, added or removed before the run. The cost
 * estimate is dropped (it was for the old group); nothing has run, so nothing is charged.
 */
export function reopenFocusGroup(actor: Actor, meta: Meta, experimentId: string): Promise<Result<undefined>> {
  return tx(actor, async (c) => {
    const e = await mustGet(c, experimentId, true);
    if (e.status !== "awaiting_approval") refuse(e.status === "preparing" ? "The focus group is still being built." : "This focus group can’t be changed now: the experiment has already run. Use “Run again” on the results to change who is in the room.");
    const g = (await L.focusGroup(c.q, c.tenantId, e.id, true)) ?? refuse("This experiment doesn’t have a focus group yet. Prepare it first.");
    if (g.status !== "approved") return ok(undefined, "The focus group is open for changes");
    await editableGroup(c, experimentId);
    await audit(c.q, { action: "research.focus_group_reopened", targetType: "research_experiment", targetId: e.id, ip: meta.ip, userAgent: meta.userAgent, metadata: {} });
    return ok(undefined, "The focus group is open for changes");
  }, "research.approve");
}

const AddSchema = z.union([
  z.object({ personaId: z.string().uuid(NO_PERSONA), groupName: z.string().trim().min(1).max(120).optional() }).strict(),
  z.object({ persona: PersonaFieldsSchema, groupName: z.string().trim().min(1).max(120).optional() }).strict(),
]);

/** Adds a persona to the focus group: one from the library, or a new one written by the person (saved to the library). */
export function addPersona(actor: Actor, meta: Meta, experimentId: string, input: z.input<typeof AddSchema>): Promise<Result<{ personaId: string }>> {
  return tx(actor, async (c) => {
    const p = AddSchema.parse(input);
    const { e, g } = await editableGroup(c, experimentId);
    let personaId: string, group: string;
    if ("personaId" in p) {
      const found = (await L.getPersona(c.q, c.tenantId, p.personaId)) ?? refuse(NO_PERSONA);
      if (found.status !== "active") refuse(NO_PERSONA);
      personaId = found.id; group = p.groupName ?? found.segment;
    } else {
      personaId = await L.insertPersona(c.q, c.tenantId, { ...p.persona, origin: "added", createdBy: c.userId,
        evidence: [{ title: "Added by a person on your team", url: null, publishedAt: new Date().toISOString().slice(0, 10), kind: "added_by_person" }] });
      group = p.groupName ?? p.persona.segment;
    }
    if (g.members.some((m) => m.personaId === personaId)) refuse("That persona is already in this focus group.");
    const max = Math.min(profileFor(e.modelType).panel.max, 10_000);
    if (g.members.length + 1 > max) refuse(`This research takes up to ${max} personas in the focus group.`);
    await L.addMember(c.q, c.tenantId, g.id, personaId, group);
    await audit(c.q, { action: "research.focus_group_changed", targetType: "research_experiment", targetId: e.id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { change: "added", personaId, fromLibrary: "personaId" in p } });
    return ok({ personaId }, "Persona added to the focus group");
  }, "research.approve");
}

/** Takes a persona out of the focus group (it stays in the library). */
export function removeFromFocusGroup(actor: Actor, meta: Meta, experimentId: string, personaId: string): Promise<Result<undefined>> {
  return tx(actor, async (c) => {
    if (!R.isId(personaId)) refuse(NO_PERSONA);
    const { e, g } = await editableGroup(c, experimentId);
    if (!(await L.removeMember(c.q, c.tenantId, g.id, personaId))) refuse("That persona isn’t in this focus group.");
    await audit(c.q, { action: "research.focus_group_changed", targetType: "research_experiment", targetId: e.id, ip: meta.ip, userAgent: meta.userAgent, metadata: { change: "removed", personaId } });
    return ok(undefined, "Persona removed from the focus group");
  }, "research.approve");
}

/** Moves a persona to another group of the mix (a segment, stakeholder group or market). */
export function moveToGroup(actor: Actor, meta: Meta, experimentId: string, personaId: string, groupName: string): Promise<Result<undefined>> {
  return tx(actor, async (c) => {
    if (!R.isId(personaId)) refuse(NO_PERSONA);
    const name = z.string().trim().min(1, "Name the group").max(120).parse(groupName);
    const { e, g } = await editableGroup(c, experimentId);
    if (!g.members.some((m) => m.personaId === personaId)) refuse("That persona isn’t in this focus group.");
    await L.addMember(c.q, c.tenantId, g.id, personaId, name);
    await audit(c.q, { action: "research.focus_group_changed", targetType: "research_experiment", targetId: e.id, ip: meta.ip, userAgent: meta.userAgent, metadata: { change: "moved", personaId } });
    return ok(undefined, "Persona moved");
  }, "research.approve");
}

const key = (i: number) => `P${String(i + 1).padStart(2, "0")}`;

/**
 * Approves the focus group. Its size must suit the research model and the business's plan. The personas are frozen as a
 * snapshot: that is exactly what the engine receives, whatever is edited in the library later.
 */
export async function approveFocusGroup(actor: Actor, meta: Meta, experimentId: string): Promise<Result<FocusGroupView>> {
  const s = await settings();
  return tx(actor, async (c) => {
    const e = await mustGet(c, experimentId, true);
    if (e.status !== "awaiting_approval") refuse("This focus group isn’t waiting for approval.");
    const g = (await L.focusGroup(c.q, c.tenantId, e.id, true)) ?? refuse("This experiment doesn’t have a focus group yet. Prepare it first.");
    if (g.status === "approved") refuse("This focus group is already approved.");
    const size = g.members.length;
    const problem = panelProblem(e.modelType, size, e.inputs);
    if (problem) refuse(problem);
    const cap = await planCap(c, s);
    if (size > cap.maxPersonas) refuse(`Your plan allows up to ${cap.maxPersonas} personas in a focus group. Remove some, or upgrade your plan.`);
    const evidence = await L.evidenceFor(c.q, c.tenantId, e.id);
    const personas: (PersonaRecord & { personaId: string })[] = [];
    for (const [i, m] of g.members.entries()) {
      const p = (await L.getPersona(c.q, c.tenantId, m.personaId))!;
      // Each persona's evidence, as refs into this run's evidence (matched by link, else by title).
      const refs = evidence.filter((x) => p.evidence.some((pe) => (pe.url && pe.url === x.url) || pe.title === x.title)).map((x) => x.ref).slice(0, 20);
      personas.push({ key: key(i), personaId: p.id, segment: m.groupName, label: p.label, role: p.role, demographics: p.demographics, income: p.income,
        needs: p.needs, habits: p.habits, objections: p.objections, profile: p.profile, evidenceRefs: refs });
    }
    const groups = spreadOf(personas.map((p) => p.segment));
    await L.approve(c.q, c.tenantId, g.id, c.userId, { groups, personas });
    await audit(c.q, { action: "research.focus_group_approved", targetType: "research_experiment", targetId: e.id, ip: meta.ip, userAgent: meta.userAgent, metadata: { personas: size, groups: groups.length } });
    await publish(c.q, { type: "research.focus_group_approved", payload: { experimentId: e.id, personas: size } });
    return ok(await viewOf(c, e, (await L.focusGroup(c.q, c.tenantId, e.id))!, s), "Focus group approved");
  }, "research.approve");
}
const spreadOf = (names: string[]) => [...names.reduce((m, n) => m.set(n, (m.get(n) ?? 0) + 1), new Map<string, number>())].map(([name, count]) => ({ name, count }));

// ---------- Cost ----------

/** What a run is estimated to cost, held until it finishes. */
export type CostEstimate = { estimateId: string; credits: number; personas: number; rounds: number };

async function tokenPrice(q: Queryable) {
  const op = (await priceBook(q)).ops.find((o) => o.key === TOKEN_OP);
  return { version: (await priceBook(q)).version, credits: op?.credits ?? FALLBACK_TOKEN_PRICE.credits, cost: op?.cost ?? FALLBACK_TOKEN_PRICE.cost };
}

async function computeEstimate(c: { q: Queryable; tenantId: string }, e: R.Experiment, g: L.FocusGroupRow, s: ResearchSettings): Promise<R.Estimate> {
  const snap = g.snapshot!;
  const personas = snap.personas.length;
  const cap = await planCap(c, s);
  const prof = profileFor(e.modelType);
  const pv = panelView(e.inputs);
  const rounds = pv.rounds;
  if (rounds > Math.min(cap.maxRounds, prof.maxRounds)) refuse(`Your plan allows up to ${Math.min(cap.maxRounds, prof.maxRounds)} discussion rounds. Lower the rounds, or upgrade your plan.`);
  const evidence = (await L.evidenceFor(c.q, c.tenantId, e.id)).length;
  const proto = protocolFor(pv, personas);
  const shape: PlanShape = { personas, groups: Math.max(snap.groups.length, groupsFor(personas)), rounds, interviews: proto.interviews, questions: pv.questions.length,
    options: pv.options.length, evidence };
  const w = prof.estimate(e.inputs, shape);
  const price = await tokenPrice(c.q);
  const credits = Math.max(1, Math.ceil((w.tokens / 1000) * price.credits));
  const costCents = Math.ceil((w.tokens / 1000) * price.cost * 100);
  const estimateId = createHash("sha256").update(JSON.stringify({ e: e.id, a: g.approvedAt, shape, w, price, cap })).digest("hex").slice(0, 24);
  return { estimateId, tokens: w.tokens, llmCalls: w.llmCalls, credits, costCents, personas, rounds };
}

/** What the run will cost at most, in credits. Shown before the run; run() needs this estimate's id. Needs an approved group. */
export async function estimateCost(actor: Actor, experimentId: string): Promise<Result<CostEstimate>> {
  const s = await settings();
  return tx(actor, async (c) => {
    const e = await mustGet(c, experimentId, true);
    const g = await L.focusGroup(c.q, c.tenantId, e.id);
    if (!g || g.status !== "approved") refuse("Approve the focus group first, then we can work out the cost.");
    const est = await computeEstimate(c, e, g!, s);
    await L.saveEstimate(c.q, c.tenantId, e.id, est);
    return ok({ estimateId: est.estimateId, credits: est.credits, personas: est.personas, rounds: est.rounds }, `Up to ${est.credits} credits`);
  });
}

async function refundHeld(q: Queryable, tenantId: string, id: string, reason: string, charged = 0): Promise<number> {
  const held = await L.settle(q, tenantId, id, charged);
  const back = held - Math.min(charged, held);
  if (back > 0) {
    await Ledger.addEntry(q, { tenantId, delta: back, reason, kind: "refund", actorUserId: null, op: TOKEN_OP });
    // What comes back also comes off the marketing department's month. Background work acts for the business as the system.
    await recordResearchSpend(q, { userId: SYSTEM_USER_ID, tenantId, role: "owner" }, { experimentId: id, credits: -back });
  }
  return back;
}

// ---------- Running ----------

/**
 * Queues the run and returns straight away. Needs an approved focus group and the current estimate, accepted by the
 * person: its credits are held now, and whatever the run doesn't use comes back when it finishes (all of it if it fails).
 */
export async function run(actor: Actor, meta: Meta, experimentId: string, accept?: { acceptedEstimateId?: string }): Promise<Result<ExperimentStatus>> {
  const s = await settings();
  return tx(actor, async (c) => {
    const e = await mustGet(c, experimentId, true);
    if (isActive(e.status)) refuse("This experiment is already running.");
    if (e.status === "complete") refuse("This experiment has already finished. Copy it to run it again.");
    if (await modelPaused(c.q, e.modelType)) refuse(PAUSED(e.modelType));
    kindOn(actor, e.modelType);
    await assertCurrentConsent(c.q, c.tenantId, c.userId);
    if (e.status === "draft" || e.status === "preparing") refuse("Prepare the experiment and approve its focus group first.");
    const g = await L.focusGroup(c.q, c.tenantId, e.id);
    if (!g || g.status !== "approved") refuse("Nothing runs until the focus group is approved.");
    await mediaReady(c, e.inputs);
    await writable(c);
    // Serialise per business, so two clicks at once can't both get past the limits or spend the same credits.
    await c.q.query("select pg_advisory_xact_lock(hashtextextended('research.active:' || $1, 0))", [c.tenantId]);
    if ((await R.countActive(c.q, c.tenantId)) >= MAX_ACTIVE) refuse(`You can have up to ${MAX_ACTIVE} research runs going at once. Wait for one to finish, or cancel one.`);
    const est = await computeEstimate(c, e, g!, s);
    if (!accept?.acceptedEstimateId || accept.acceptedEstimateId !== est.estimateId) {
      await L.saveEstimate(c.q, c.tenantId, e.id, est);
      refuse(`The cost has changed. This run will cost up to ${est.credits} credits. Check it and run again.`);
    }
    // The marketing department's monthly budget. Members may run within it; over it, a lead approves first (the owner
    // sets the budget and is never stopped). The approval is kept with this estimate, so pressing run again after the
    // decision goes through, and a changed cost needs a new approval.
    const prior = e.estimate?.estimateId === est.estimateId ? e.estimate.approvalId : undefined;
    const budget = await checkRunBudget(c.q, c.actor, est.credits, { approvalId: prior });
    if (!budget.ok) {
      const approvalId = prior ?? (await submitForApproval(c.q, c.actor, {
        kind: "over_budget_run", title: `Research run over budget (${est.credits} credits)`, experimentId: e.id, credits: est.credits,
        payload: { modelType: e.modelType, credits: est.credits, leftThisMonth: budget.left, personas: est.personas, rounds: est.rounds },
        sourceRef: { module: "research", id: `${e.id}:${est.estimateId}` },
      }, c.userId, meta)) ?? undefined;
      await L.saveEstimate(c.q, c.tenantId, e.id, { ...est, approvalId });
      // Not thrown: the approval request is kept.
      return { ok: false, field: "budget", error: `This run needs up to ${est.credits} credits and your marketing budget has ${budget.left} left this month. We've asked a marketing lead to approve it. Run it again once it's approved.` };
    }
    if ((await Ledger.balance(c.q, c.tenantId)) < est.credits) refuse(`This run needs up to ${est.credits} credits and your business doesn’t have enough. Top up and try again.`);
    await Ledger.addEntry(c.q, { tenantId: c.tenantId, delta: -est.credits, reason: "Research run (held; unused credits come back)", kind: "usage", actorUserId: c.userId,
      op: TOKEN_OP, units: Math.ceil(est.tokens / 1000) });
    await L.saveEstimate(c.q, c.tenantId, e.id, { ...est, approvalId: prior });
    await L.hold(c.q, c.tenantId, e.id, est.credits);
    await recordResearchSpend(c.q, c.actor, { experimentId: e.id, credits: est.credits, approvalId: prior ?? null });
    await R.markQueued(c.q, c.tenantId, e.id);
    await R.enqueue(c.q, c.tenantId, { experimentId: e.id, operation: "start", maxAttempts: MAX_ATTEMPTS });
    await audit(c.q, { action: "research.experiment_run", targetType: "research_experiment", targetId: e.id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { modelType: e.modelType, credits: est.credits, personas: est.personas, rounds: est.rounds } });
    await publish(c.q, { type: "research.experiment_queued", payload: { experimentId: e.id } });
    return ok(statusOf((await R.get(c.q, c.tenantId, e.id))!), "Research run queued");
  });
}

/**
 * Refuses to prepare or run while any of the experiment's files is still being seen and heard, or was refused, so the
 * evidence and the engine always get the finished record. Keeps the files 90 more days.
 *
 * When nothing can look at files (the media service isn't set up), waiting would never end: a video or sound ad is
 * refused with a plain way forward, and an Idea or Reaction test's own files are left out (they only add evidence; the
 * evidence source skips files that aren't ready) so the experiment can go ahead.
 */
async function mediaReady(c: Ctx, inputs: unknown): Promise<void> {
  const ids = mediaIdsOf(inputs);
  if (!ids.length) return;
  if (!mediaAnalysisOn()) {
    const ads = inputs && typeof inputs === "object" ? (inputs as { ads?: unknown }).ads : undefined;
    if (Array.isArray(ads) && ads.some((a) => typeof (a as { mediaAssetId?: unknown })?.mediaAssetId === "string")) refuse(NO_AV_ADS);
    return;
  }
  const r = await mediaReadiness(c.q, c.tenantId, ids);
  if (r.missing) refuse("One of your files has been deleted. Upload it again and copy the experiment.");
  if (r.refused.length) refuse(`One of your files couldn’t be used: ${r.refused[0]} Replace it and copy the experiment.`);
  if (r.waiting) refuse("We’re still looking at and listening to your files. This usually takes a few minutes. Try again soon.");
  await touchMedia(c.q, c.tenantId, ids);
}

// ---------- Desired outcome: variant runs ----------

/**
 * What one variant of a finished run costs at most, in credits. A variant changes the brief or audience only, so it
 * runs with the same approved focus group, rounds and evidence as the run it builds on. Null when that run has no
 * approved focus group (it can't be varied).
 */
export async function variantRunCredits(q: Queryable, tenantId: string, baseId: string, groupFromId?: string): Promise<number | null> {
  const s = await settings();
  const base = await R.get(q, tenantId, baseId);
  const g = base ? await L.focusGroup(q, tenantId, groupFromId ?? base.id) : null;
  if (!base || !g || g.status !== "approved" || !g.snapshot) return null;
  return (await computeEstimate({ q, tenantId }, base, g, s)).credits;
}

/**
 * Queues one variant of a finished run, inside the caller's transaction (desired-outcome rounds). The variant reuses the
 * base run's evidence and approved focus group, which the lead already approved, so it goes straight to running. Its
 * credits are held now like any run's; unused credits come back when it finishes, all of them if it fails. The caller
 * checks the round's total against the balance, the budget and the active-run limit first.
 */
export async function queueVariantRun(q: Queryable, actor: Actor, base: R.Experiment, change: { brief: string; audience: R.Experiment["audience"] }, groupFromId?: string): Promise<{ experimentId: string; credits: number }> {
  kindOn(actor, base.modelType);
  const s = await settings();
  const tenantId = base.tenantId;
  // groupFromId: run with another experiment's approved focus group (a saved group) instead of the base run's own.
  const g = (await L.focusGroup(q, tenantId, groupFromId ?? base.id)) ?? refuse("The run these changes build on has no approved focus group.");
  if (g.status !== "approved" || !g.snapshot) refuse("The run these changes build on has no approved focus group.");
  const id = await R.insert(q, tenantId, { createdBy: actor.userId, modelType: base.modelType, brief: change.brief, audience: change.audience, inputs: base.inputs,
    studyId: base.studyId, competitors: base.competitors, parentId: base.id });
  const evidence = await L.evidenceFor(q, tenantId, base.id);
  await L.replaceEvidence(q, tenantId, id, evidence.map((x) => ({ source: x.source, kind: x.kind, title: x.title, url: x.url, snippet: x.snippet, publishedAt: x.publishedAt })));
  const fg = await L.proposeFocusGroup(q, tenantId, id, g.snapshot!.personas.map((p) => ({ personaId: p.personaId, groupName: p.segment })));
  await L.approve(q, tenantId, fg, actor.userId, g.snapshot!);
  await L.setStatus(q, tenantId, id, "awaiting_approval", ["draft"]);
  const e = (await R.get(q, tenantId, id))!;
  const est = await computeEstimate({ q, tenantId }, e, (await L.focusGroup(q, tenantId, id))!, s);
  await Ledger.addEntry(q, { tenantId, delta: -est.credits, reason: "Research run (held; unused credits come back)", kind: "usage", actorUserId: actor.userId,
    op: TOKEN_OP, units: Math.ceil(est.tokens / 1000) });
  await L.saveEstimate(q, tenantId, id, est);
  await L.hold(q, tenantId, id, est.credits);
  await recordResearchSpend(q, actor, { experimentId: id, credits: est.credits });
  await R.markQueued(q, tenantId, id);
  await R.enqueue(q, tenantId, { experimentId: id, operation: "start", maxAttempts: MAX_ATTEMPTS });
  await publish(q, { type: "research.experiment_created", payload: { experimentId: id, modelType: base.modelType } });
  await publish(q, { type: "research.experiment_queued", payload: { experimentId: id } });
  return { experimentId: id, credits: est.credits };
}

/** The business's credit balance. */
export async function creditBalance(q: Queryable, tenantId: string): Promise<number> {
  return Ledger.balance(q, tenantId);
}

// ---------- After the run ----------

/** What happened in each protocol stage, by speaker. */
export type TranscriptView = { stages: { stage: string; label: string; entries: { speaker: string; round?: number; text: string; cites: string[] }[] }[] };

/** What happened in each protocol stage. Speakers are shown by persona label; the critic and moderator by role. */
export function transcriptFor(actor: Actor, experimentId: string): Promise<Result<TranscriptView>> {
  return tx(actor, async (c) => {
    const e = await mustGet(c, experimentId);
    const t = await L.transcriptFor(c.q, c.tenantId, e.id);
    if (!t) refuse("This experiment hasn’t finished yet, so there is no transcript.");
    const names = new Map(((await L.focusGroup(c.q, c.tenantId, e.id))?.snapshot?.personas ?? []).map((p) => [p.key, p.label]));
    const who = (s: string) => (s === "critic" ? "Critic" : s === "moderator" ? "Moderator" : names.get(s) ?? s);
    return ok({ stages: t!.stages.map((st) => ({ stage: st.stage, label: STATUS_LABELS[st.stage], entries: st.entries.map((x) => ({ speaker: who(x.speaker), round: x.round, text: x.text, cites: x.cites })) })) });
  });
}

/** Where this experiment agrees or conflicts with another model in the same study. */
export type ValidationView = L.ValidationRow & { otherModelName: string };
/** Where this experiment's findings agree or conflict with other models in the same study. Conflicts first. */
export function validationsFor(actor: Actor, experimentId: string): Promise<Result<ValidationView[]>> {
  return tx(actor, async (c) => {
    await mustGet(c, experimentId);
    return ok((await L.validationsFor(c.q, c.tenantId, experimentId)).map((v) => ({ ...v, otherModelName: MODEL_LABELS[v.otherModelType as ModelType]?.name ?? "Another model" })));
  });
}

/**
 * For other modules (the sales hand-off): the buyer profile of a complete experiment, read inside the caller's own
 * business transaction, so row-level security decides. Null when it isn't there or isn't finished.
 */
export async function buyerProfileFor(q: Queryable, experimentId: string): Promise<ResearchResult["buyerProfile"] | null> {
  if (!R.isId(experimentId)) return null;
  const r = await q.query<{ p: ResearchResult["buyerProfile"] | null }>(
    "select result->'buyerProfile' p from research.experiments where id = $1 and tenant_id = app.current_tenant() and status = 'complete'", [experimentId]);
  return r.rows[0]?.p ?? null;
}

// ---------- The hand-off to sales and learning ----------

const NO_BUYERS = "This experiment found no buyers to send to sales.";

/**
 * "Send buyer profile to sales": the marketing lead (or owner) approves the experiment's buyer profile for sales. Publishes
 * research.buyer_profile.approved with the profile and playbook seeds; the sales module builds a draft list from it.
 * Audited, and refused once already sent.
 */
export async function sendBuyerProfile(actor: Actor, meta: Meta, experimentId: string): Promise<Result<{ experimentId: string }>> {
  assertCan(actor, "marketing.approve", { tenantId: actor.tenantId });
  try {
    return await withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" }, async (q) => {
      await sendBuyerProfileIn(q, actor, experimentId, meta);
      return ok({ experimentId }, "Buyer profile sent to sales. A draft buyer list will be ready to review shortly.");
    });
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, error: e.message };
    if (e instanceof ReadOnlyAccount) return { ok: false, error: e.message };
    throw e;
  }
}

/**
 * The same inside the caller's transaction, for the marketing approvals inbox when a lead approves a member's request.
 * The caller has checked marketing.approve; the experiment must belong to the caller's business (RLS and tenant check).
 */
export async function sendBuyerProfileIn(q: Queryable, actor: Actor, experimentId: string, meta: Meta = { ip: "", userAgent: "" }): Promise<void> {
  assertCan(actor, "marketing.approve", { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!;
  const e = (await R.get(q, tenantId, experimentId, true)) ?? refuse(NOT_FOUND);
  if (e.status !== "complete" || !e.result) refuse("This experiment hasn’t finished yet, so there’s no buyer profile to send.");
  const p = e.result!.buyerProfile as ResearchResult["buyerProfile"] | null;
  if (!p || !p.jobTitles?.length) refuse(NO_BUYERS);
  const sent = (await q.query<{ at: Date | null }>("select sent_to_sales_at at from research.experiments where tenant_id = $1 and id = $2", [tenantId, e.id])).rows[0]?.at;
  if (sent) refuse("This buyer profile has already been sent to sales.");
  await assertWritable(q, tenantId, actor.role === "owner" ? "owner" : "team");
  await q.query("update research.experiments set sent_to_sales_at = now(), sent_to_sales_by = $3 where tenant_id = $1 and id = $2", [tenantId, e.id, actor.userId]);
  const r = e.result!;
  await publish(q, { type: "research.buyer_profile.approved", payload: {
    experimentId: e.id, modelType: e.modelType,
    profile: { industries: p!.industries, companySize: p!.companySize, locations: p!.locations, jobTitles: p!.jobTitles, signals: p!.signals.map((s) => ({ kind: s.kind, detail: s.detail })) },
    playbook: {
      objections: r.objections.slice(0, 8).map((o) => ({ label: o.label, detail: o.detail })),
      recommendations: r.recommendations.slice(0, 6).map((x) => ({ change: x.change, why: x.why })),
    },
  } });
  await audit(q, { action: "research.buyer_profile_sent", targetType: "research_experiment", targetId: e.id, ip: meta.ip, userAgent: meta.userAgent,
    metadata: { modelType: e.modelType, industries: p!.industries.length, titles: p!.jobTitles.length } });
}

/** Whether the "Send buyer profile to sales" button should show: finished, has buyers, not sent yet. */
export function hasBuyerProfile(actor: Actor, experimentId: string): Promise<Result<{ sendable: boolean; sent: boolean }>> {
  return tx(actor, async (c) => {
    const e = await mustGet(c, experimentId);
    const sent = !!(await c.q.query<{ at: Date | null }>("select sent_to_sales_at at from research.experiments where tenant_id = $1 and id = $2", [c.tenantId, e.id])).rows[0]?.at;
    const p = e.result?.buyerProfile as ResearchResult["buyerProfile"] | null | undefined;
    return ok({ sendable: e.status === "complete" && !!p?.jobTitles?.length && !sent, sent });
  });
}

/** What learning compares with reality. Read in the caller's transaction (RLS decides); null unless complete. */
export type Prediction = {
  experimentId: string; modelType: ModelType; predictionId: string | null;
  topObjections: { label: string; rank: number; share: number }[];
  bestSegments: string[];
  optionScores: { label: string; score: number }[];
};
/** The prediction recorded for an experiment, or null. */
export async function predictionFor(q: Queryable, experimentId: string): Promise<Prediction | null> {
  if (!R.isId(experimentId)) return null;
  const e = (await q.query<{ model_type: ModelType; result: ResearchResult }>(
    "select model_type, result from research.experiments where id = $1 and tenant_id = app.current_tenant() and status = 'complete'", [experimentId])).rows[0];
  if (!e) return null;
  // The calibration store holds what was predicted when the run finished; older runs (before the store) fall back to the result.
  const stored = await L.predictionRow(q, experimentId);
  const p = stored?.prediction ?? predictionOf(e.model_type, e.result);
  return {
    experimentId, modelType: e.model_type, predictionId: stored?.id ?? null,
    topObjections: p.topObjections, bestSegments: p.bestSegments, optionScores: p.optionScores,
  };
}

/** One ad the Ad test judged, for the Learning area's "predicted vs real" table (labels match the ads' option labels). */
export type AdCreative = { adId: string; label: string; format: string; hasFile: boolean; predictedRank: number; audienceScore: number; expertScore: number | null };
/**
 * The ads of one complete Ad test in the caller's business, in predicted order, for another module in the caller's
 * transaction (learning). Says whether each ad was a picture, video or sound file we looked at or listened to; no file
 * contents, names or links leave this module. Empty for any other model or an unknown experiment.
 */
export async function adCreatives(q: Queryable, experimentId: string): Promise<AdCreative[]> {
  if (!R.isId(experimentId)) return [];
  const e = (await q.query<{ inputs: { ads?: { id: string; name: string; format: string; imageAssetId?: string; mediaAssetId?: string }[] }; result: ResearchResult }>(
    "select inputs, result from research.experiments where id = $1 and tenant_id = app.current_tenant() and status = 'complete' and model_type = 'ad_test'", [experimentId])).rows[0];
  if (!e?.result?.adTest) return [];
  const inputs = new Map((e.inputs.ads ?? []).map((a) => [a.id, a]));
  return e.result.adTest.ads.map((a) => {
    const i = inputs.get(a.adId);
    return { adId: a.adId, label: (i?.name ?? a.name).slice(0, 300), format: i?.format ?? (a.media?.kind ?? "text"), hasFile: !!(i?.imageAssetId || i?.mediaAssetId),
      predictedRank: a.rank, audienceScore: a.overall, expertScore: a.critique?.score ?? null };
  });
}

/** The business view of a complete result, for another module in the caller's transaction (ad drafts). */
export async function resultForTenant(q: Queryable, experimentId: string): Promise<BusinessResult | null> {
  if (!R.isId(experimentId)) return null;
  const r = (await q.query<{ result: ResearchResult }>(
    "select result from research.experiments where id = $1 and tenant_id = app.current_tenant() and status = 'complete'", [experimentId])).rows[0];
  return r ? businessView(r.result) : null;
}

/** Platform only: which engine (and pinned commit) ran each experiment, for the console's accuracy per engine. */
export async function enginesForConsole(q: Queryable, experimentIds: string[]): Promise<Map<string, { engine: string; version: string }>> {
  const ids = experimentIds.filter(R.isId);
  if (!ids.length) return new Map();
  const rows = (await q.query<{ id: string; engine: string | null; version: string | null }>(
    "select id, engine_key engine, engine_commit version from research.console_runs($1::uuid[])", [ids])).rows;
  return new Map(rows.map((r) => [r.id, { engine: r.engine ?? "unknown", version: r.version ?? "unknown" }]));
}

/** Super admin console only: which engine ran an experiment, with the full run metadata and the credits. */
export async function runDetailsForConsole(actor: Actor, experimentId: string) {
  assertCan(actor, "platform.console");
  // Staff never read the experiment row itself (its brief, inputs and results need an open support session):
  // research.console_runs() returns only the run's operational columns.
  const e = await withPlatform({ userId: actor.userId }, (q) => R.consoleRun(q, experimentId));
  if (!e) return null;
  return { id: e.id, tenantId: e.tenantId, modelType: e.modelType, engine: e.engineKey, status: e.status, percent: e.percent, startedAt: e.startedAt,
    finishedAt: e.finishedAt, runMetadata: e.runMetadata, estimate: e.estimate, creditsHeld: e.creditsHeld, creditsCharged: e.creditsCharged, prepareFee: e.prepareFee };
}

// ---------- Learning feedback: what real customers said ----------

const GroundingSchema = z.object({
  modelType: z.string().regex(/^[a-z_]{2,40}$/),
  segment: z.string().trim().min(1).max(120),
  /** The Learning module's version for this model and segment; we keep the higher of it and our own count. */
  version: z.number().int().min(1).max(1_000_000).optional(),
  phrases: z.array(z.object({ text: z.string().trim().min(1).max(200), category: z.string().trim().min(1).max(40), share: z.number().min(0).max(1) })).max(20),
});

/** Stores what real customers said against the business's model and segment. Runs inside that business's RLS. */
export async function applyGrounding(q: Queryable, tenantId: string, payload: unknown): Promise<number | null> {
  const p = GroundingSchema.safeParse(payload);
  if (!p.success) return null;
  // Defence in depth: the Learning module cleans phrases, and we strip anything that still looks like contact details.
  const phrases = p.data.phrases.map((x) => ({ ...x, text: x.text.replace(/[^\s@]+@[^\s@]+/g, "").replace(/https?:\/\/\S+/g, "").replace(/\+?\d[\d\s().-]{6,}\d/g, "").trim() }))
    .filter((x) => x.text.length > 0);
  return L.upsertGrounding(q, tenantId, { modelType: p.data.modelType, segment: p.data.segment, phrases }, p.data.version);
}

registerConsumer({
  name: "research.grounding",
  types: ["learning.grounding_updated"],
  async handle(q, e) {
    if (!e.tenantId) return;
    await applyGrounding(q, e.tenantId, e.payload);
  },
});

// ---------- Background work ----------

/** Engine errors are logged for the platform, cleaned of anything that looks like a key, an address or a long id. */
const clean = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/[A-Za-z0-9_-]{24,}/g, "[redacted]").replace(/[^\s@]+@[^\s@]+/g, "[email]").slice(0, 300);
const log = (msg: string, f: Record<string, unknown>) => console.error(JSON.stringify({ level: "error", msg, ...f }));

/** A handler that wants another turn says after how long (the poll job checks again). */
type Again = { againMs: number } | void;

async function failRun(tenantId: string, id: string, error: string) {
  const failed = await withSystem(tenantId, async (q) => {
    const e = await R.get(q, tenantId, id, true);
    if (!e || isFinal(e.status)) return null;
    if (e.status === "preparing") { await L.failPrepare(q, tenantId, id, PREP_FAILED); await publish(q, { type: "research.experiment_failed", payload: { experimentId: id } }); return null; }
    await R.finish(q, tenantId, id, { status: "failed", error });
    await refundHeld(q, tenantId, id, "Research run failed: credits returned");
    await publish(q, { type: "research.experiment_failed", payload: { experimentId: id } });
    return e;
  });
  if (failed) await alertFailure(failed.engineKey ?? engineKeyFor(failed.modelType), failed.modelType, error);
}

/**
 * Failed runs alert the super admin: one open alert per engine per hour, however many runs fail in it. No brief,
 * audience or business name in it, only the engine, the model and the reason we showed the business.
 */
async function alertFailure(engineKey: string, modelType: ModelType, reason: string) {
  const hour = new Date().toISOString().slice(0, 13);
  try {
    await asPlatform((q) => raiseAlert(q, { kind: "research_failure", severity: "medium", ref: `research:${engineKey}:${hour}`,
      summary: `Research runs are failing on the ${engineKey} engine (${MODEL_LABELS[modelType].name}): ${reason}`, label: "Research engines" }));
  } catch (err) { log("research failure alert couldn't be raised", { engine: engineKey, error: clean(err) }); }
}

/**
 * Writes one line of the live preparation log in its own short transaction, so the screen sees it while the
 * preparation is still going. A line that can't be written never stops the preparation.
 */
async function note(e: R.Experiment, l: Parameters<typeof L.addPrepareLine>[3]): Promise<void> {
  try { await withSystem(e.tenantId, (q) => L.addPrepareLine(q, e.tenantId, e.id, l)); }
  catch (err) { log("research prepare log line couldn't be written", { experimentId: e.id, error: clean(err) }); }
}

/**
 * Listens to what people say about the business's subject (discussions.ts), logging each step. Never throws: with no
 * platform switched on, or nothing found, it says so and the people are written from the other evidence.
 */
async function hear(e: R.Experiment, useCase: Parameters<typeof listen>[1]): Promise<Awaited<ReturnType<typeof listen>> | null> {
  const where = useCase.country ?? e.audience.locations[0] ?? null;
  await note(e, { step: "listen", text: `Listening to what people say about this${where ? ` in ${where}` : ""}` });
  let heard: Awaited<ReturnType<typeof listen>>;
  try { heard = await withSystem(e.tenantId, (q) => listen(q, useCase, e.competitors, e.audience.locations, e.tenantId)); }
  catch (err) { log("research listening failed", { experimentId: e.id, error: clean(err) }); await note(e, { step: "listen", text: "We couldn’t listen to public discussion this time, so the people are written from the other evidence" }); return null; }
  const s = heard.summary;
  if (!s.total) {
    await note(e, { step: "listen", text: s.platforms ? `Very little public discussion found${s.country ? ` in ${s.country}` : ""}, so we didn’t fill the gap with other countries`
      : "No discussion sources are switched on yet, so the people are written from the other evidence" });
    return heard;
  }
  await note(e, { step: "listen", text: `Found ${s.total} ${s.total === 1 ? "conversation" : "conversations"} in ${placesText(s.places)}` });
  await note(e, { step: "listen", text: "Read what people praise and criticise" });
  await note(e, { step: "listen", text: s.voices.length ? `Found ${s.voices.length} distinct ${s.voices.length === 1 ? "voice" : "voices"}: ${s.voices.map((v) => v.label).join("; ")}` : "No clear groups of voices yet: too few posts say similar things" });
  return heard;
}

/** Each voice as an evidence item the engines can cite: who they are, how many, what they praise and criticise. */
function voiceEvidence(heard: Awaited<ReturnType<typeof listen>> | null): EvidenceDraft[] {
  if (!heard) return [];
  return heard.summary.voices.flatMap((v) => {
    const first = heard.posts[v.sample[0]];
    if (!first) return [];
    const parts = [`${Math.round(v.share * 100)}% of ${heard.summary.total} public posts in ${v.places.map((p) => PLACE_LABELS[p]).join(", ")}${heard.summary.country ? ` (${heard.summary.country})` : ""}.`,
      v.praises.length ? `They praise ${v.praises.join(", ")}.` : "", v.criticises.length ? `They criticise ${v.criticises.join(", ")}.` : "",
      v.roles.length ? `Often: ${v.roles.join("; ")}.` : "", `For example: “${first.text.slice(0, 200)}”`];
    return [{ source: "discussions", kind: "web" as const, title: `What people say: ${v.label}`.slice(0, 300), url: first.url, snippet: parts.filter(Boolean).join(" ").slice(0, 600), publishedAt: first.publishedAt }];
  });
}

/** Gathers evidence, then refreshes and drafts personas and proposes the focus group, logging each step as it goes. */
async function prep(e: R.Experiment): Promise<Again> {
  if (e.status !== "preparing") return;
  const s = await settings();
  await withSystem(e.tenantId, (q) => L.clearPrepareLog(q, e.tenantId, e.id)); // a retry starts its log afresh
  await note(e, { step: "start", text: "Starting to build your focus group" });
  const found = await withSystem(e.tenantId, (q) => gather({ q, tenantId: e.tenantId, modelType: e.modelType, brief: e.brief, audience: e.audience, inputs: e.inputs, competitors: e.competitors },
    async (key, kept) => { if (kept !== null) await note(e, { step: "evidence", text: `Looked through ${sourceLabel(key)}: ${kept} found` }); }));
  if (found.failed.length) {
    log("research evidence source failed", { experimentId: e.id, sources: found.failed });
    const n = found.failed.length;
    await note(e, { step: "evidence", text: n === 1 ? "One source didn’t answer, so we went ahead without it" : `${n} sources didn’t answer, so we went ahead without them` });
  }
  // Read the business before writing anyone (outside any transaction: the reader may call the research AI model).
  await note(e, { step: "understand", text: "Understanding your business" });
  const view = panelView(e.inputs);
  const useCase = await understand({ tenantId: e.tenantId, brief: e.brief, audience: e.audience, options: view.options, evidence: found.items.map((x) => ({ title: x.title, snippet: x.snippet })) });
  await note(e, { step: "understand", text: `Understood: ${useCase.offer.length > 150 ? useCase.offer.slice(0, 149).trimEnd() + "…" : useCase.offer}` });
  // Listen to what real people say, in the business's own country (outside any transaction: platforms are called).
  const heard = await hear(e, useCase);
  // Read this month's local news in the business's country (outside any transaction: the data source is called).
  const local = await readLocal(e, useCase);
  const evidenceItems = [...voiceEvidence(heard), ...localEvidence(local), ...found.items].slice(0, MAX_EVIDENCE);
  // Save what was read and gather what the writers need, in one short transaction.
  const ready = await withSystem(e.tenantId, async (q) => {
    const cur = await R.get(q, e.tenantId, e.id, true);
    if (!cur || cur.status !== "preparing") return null;
    await L.replaceEvidence(q, e.tenantId, e.id, evidenceItems);
    await L.setUseCase(q, e.tenantId, e.id, useCase);
    await L.replaceDiscussion(q, e.tenantId, e.id, heard?.posts ?? [], (i) => heard?.memberOf[i] ?? null, heard?.summary.country ?? null);
    const prof = profileFor(e.modelType), cap = capFor(s, (await getTenant(q, e.tenantId))?.planKey ?? null);
    let n = Math.max(prof.panel.min, Math.min(panelView(e.inputs).personaCount, cap.maxPersonas, prof.panel.max));
    const step = stepFor(e.modelType, e.inputs);
    if (step > 1) n = Math.max(step, n - (n % step));
    return { n, evidence: await L.evidenceFor(q, e.tenantId, e.id), facts: await audienceFacts(q).catch(() => null), grounding: await L.groundingFor(q, e.tenantId, e.modelType) };
  });
  if (!ready) return;
  const { n, evidence, facts, grounding } = ready;
  // Who should be in the room: typed group names are suggestions; the brief decides the rest (outside any transaction).
  const plan = await planGroups(e, useCase, local, n);
  const voices = heard?.summary.voices ?? [];
  let written = 0, made = 0;
  type Seat = { groupName: string; reuse: Persona | null; draft: Awaited<ReturnType<ReturnType<typeof personaWriter>["write"]>> | null; voice: number | null };
  const seats: Seat[] = [];
  for (const grp of plan.groups) {
    const reuse = (await withSystem(e.tenantId, (q) => L.activePersonas(q, e.tenantId, grp.name))).slice(0, grp.count);
    for (const p of reuse) {
      await note(e, { step: "personas", text: `Bringing back person ${made + 1} of ${n} from your library: ${p.label}`, done: made, total: n });
      seats.push({ groupName: grp.name, reuse: p, draft: null, voice: null }); made++;
    }
    const need = grp.count - reuse.length;
    if (need <= 0) continue;
    await note(e, { step: "personas", text: need === 1 ? `Writing person ${made + 1} of ${n}: ${grp.name}` : `Writing ${need} people for ${grp.name} (${made + 1}–${made + need} of ${n})`, done: made, total: n });
    const v = voices.length ? written % voices.length : null;
    const input = { tenantId: e.tenantId, brief: e.brief, audience: e.audience, inputs: panelView(e.inputs), segment: grp.name, index: reuse.length, facts, evidence,
      grounding: grounding.find((x) => x.segment.toLowerCase() === grp.name.toLowerCase())?.phrases ?? [], useCase, local, group: { kind: grp.kind, why: grp.why },
      voice: v === null ? null : { ...voices[v], quotes: voices[v].sample.map((k) => heard!.posts[k]).filter(Boolean) } };
    const w = personaWriter(liveWriter);
    const drafts = w.writeGroup ? await w.writeGroup(input, need) : await Promise.all(Array.from({ length: need }, (_, k) => w.write({ ...input, index: reuse.length + k })));
    for (const d of drafts.slice(0, need)) { seats.push({ groupName: grp.name, reuse: null, draft: d, voice: v }); made++; }
    written++;
  }
  await withSystem(e.tenantId, async (q) => {
    const cur = await R.get(q, e.tenantId, e.id, true);
    if (!cur || cur.status !== "preparing") return;
    const personaVoices: Record<string, number> = {};
    const members: { personaId: string; groupName: string }[] = [];
    const refreshedBy = new Map<string, { ids: string[]; version: number }>();
    for (const st of seats) {
      const said = grounding.find((x) => x.segment.toLowerCase() === st.groupName.toLowerCase());
      if (st.reuse) {
        const p = st.reuse;
        if (said && p.groundingVersion < said.version) {
          await L.updatePersona(q, e.tenantId, p.id, { ...withGrounding(p, said.phrases), groundingVersion: said.version });
          const r = refreshedBy.get(st.groupName) ?? { ids: [], version: said.version };
          r.ids.push(p.id); refreshedBy.set(st.groupName, r);
        }
        members.push({ personaId: p.id, groupName: st.groupName });
        continue;
      }
      const d = st.draft!;
      const fields = PersonaFieldsSchema.parse({ segment: d.segment, label: d.label, role: d.role, demographics: d.demographics, income: d.income, needs: d.needs, habits: d.habits, objections: d.objections, profile: d.profile });
      const id = await L.insertPersona(q, e.tenantId, { ...fields, evidence: d.evidence, origin: "built", groundingVersion: said?.version ?? 0, createdBy: null });
      if (st.voice !== null) personaVoices[id] = st.voice;
      members.push({ personaId: id, groupName: st.groupName });
    }
    for (const [segment, r] of refreshedBy) await publish(q, { type: "research.personas_refreshed", payload: { segment, personaIds: r.ids, groundingVersion: r.version } });
    if (heard) await L.setDiscussion(q, e.tenantId, e.id, { ...heard.summary, personaVoices });
    await L.setPlanAndLocal(q, e.tenantId, e.id, plan, local);
    await L.proposeFocusGroup(q, e.tenantId, e.id, members);
    await L.setStatus(q, e.tenantId, e.id, "awaiting_approval", ["preparing"]);
    const groups = new Set(members.map((m) => m.groupName)).size;
    // Inside the transaction: the line shows only if the focus group really was saved.
    await L.addPrepareLine(q, e.tenantId, e.id, { step: "ready", text: `Focus group ready: ${members.length} simulated ${members.length === 1 ? "person" : "people"} in ${groups} ${groups === 1 ? "group" : "groups"}`, done: n, total: n });
    await publish(q, { type: "research.focus_group_proposed", payload: { experimentId: e.id, personas: members.length } });
  });
}

/**
 * Reads recent local news in the business's country (local.ts), logging each step. Never throws: with the data source
 * off or nothing found, it says so and the people are written from the other evidence.
 */
async function readLocal(e: R.Experiment, useCase: UseCase): Promise<LocalContext | null> {
  let l: Awaited<ReturnType<typeof localPulse>>;
  try { l = await withSystem(e.tenantId, (q) => localPulse(q, useCase, e.audience.locations, e.audience.industries)); }
  catch (err) { log("research local news failed", { experimentId: e.id, error: clean(err) }); return null; }
  if (!l.country) { await note(e, { step: "local", text: "We couldn’t tell which country you sell in, so we didn’t read local news. Add a location to your audience next time." }); return null; }
  await note(e, { step: "local", text: `Reading this month’s local news in ${l.country}` });
  if (!l.headlines.length) { await note(e, { step: "local", text: l.failed ? "Local news couldn’t be reached this time, so we went ahead without it" : `No recent local news found for this in ${l.country}` }); }
  else await note(e, { step: "local", text: `Read ${l.headlines.length} local ${l.headlines.length === 1 ? "story" : "stories"}${l.themes.length ? `: people there are talking about ${l.themes.map((t) => LOCAL_THEME_LABELS[t]).join(", ")}` : ""}` });
  const { failed, ...rest } = l; void failed;
  return rest;
}

/** Local headlines as evidence items the engines can cite (source "local_news", shown as "local news"). */
function localEvidence(l: LocalContext | null): EvidenceDraft[] {
  return (l?.headlines ?? []).map((h) => ({ source: "local_news", kind: "web" as const, title: `Local news in ${l!.country}: ${h.title}`.slice(0, 300), url: h.url, snippet: h.snippet, publishedAt: h.publishedAt }));
}

/**
 * Plans who sits in the room. Market focus groups stay one group per market and Reaction groups stay the stakeholder
 * groups the business named (the engines report on exactly those). Every other model treats typed names as suggestions
 * and adds the roles the brief says are missing.
 */
async function planGroups(e: R.Experiment, useCase: UseCase, local: LocalContext | null, n: number): Promise<PanelPlan> {
  const view = panelView(e.inputs);
  if (e.modelType === "market" || e.modelType === "reaction") {
    const fixed = spread(n, segmentsFor(e.audience, view)).map((g) => ({ name: g.name, kind: "suggested" as const, why: e.modelType === "market" ? "One group per market you chose." : "A stakeholder group you named.", count: g.count, suggested: true }));
    return { groups: fixed, note: null, basis: "basic" };
  }
  await note(e, { step: "plan", text: "Working out who should be in the room" });
  const plan = await planPanel({ tenantId: e.tenantId, useCase, hints: view.segments, audienceDescription: e.audience.description, n, local });
  await note(e, { step: "plan", text: `${plan.groups.length} groups: ${plan.groups.map((g) => `${g.name} (${g.count})`).join(", ")}` });
  if (plan.note) await note(e, { step: "plan", text: plan.note });
  return plan;
}

async function planFor(q: Queryable, e: R.Experiment): Promise<RunPlan> {
  const g = (await L.focusGroup(q, e.tenantId, e.id))!;
  const snap = g.snapshot!;
  const evidence = await L.evidenceFor(q, e.tenantId, e.id);
  const grounding = await L.groundingFor(q, e.tenantId, e.modelType);
  const names = new Set(snap.groups.map((x) => x.name.toLowerCase()));
  return {
    tenantId: e.tenantId, modelType: e.modelType, brief: e.brief, audience: e.audience, inputs: e.inputs,
    // The engine sees persona keys only, never our ids.
    focusGroup: { groups: snap.groups, personas: snap.personas.map((p) => { const { personaId, ...rest } = p; void personaId; return rest; }) },
    evidence: evidence.map((x) => ({ ref: x.ref, title: x.title, snippet: x.snippet, kind: x.kind, publishedAt: x.publishedAt })),
    grounding: grounding.filter((x) => names.has(x.segment.toLowerCase())).map((x) => ({ segment: x.segment, phrases: x.phrases })),
    protocol: protocolFor(panelView(e.inputs), snap.personas.length),
    limits: { maxTokens: e.estimate?.tokens ?? 0 },
  };
}

async function start(e: R.Experiment): Promise<Again> {
  if (e.status !== "queued") return; // cancelled before it started: nothing to do
  const engine = e.engineKey ? engineByKey(e.engineKey) : engineFor(e.modelType);
  let ref = e.engineRef;
  if (!ref) {
    const plan = await withSystem(e.tenantId, (q) => planFor(q, e));
    if (!plan.limits.maxTokens) throw new Error("No accepted estimate for this run");
    // Market runs take the markets' public figures with them, fetched here in the background, never in a request.
    if (e.modelType === "market") {
      const gathered = await withSystem(e.tenantId, (q) => L.evidenceFor(q, e.tenantId, e.id));
      plan.market = await marketContext(e.inputs as MarketInputs, gathered);
    }
    try { ref = await engine.createExperiment(plan); }
    catch (err) {
      // Not set up for this model: retrying won't help, and a demo result in its place would mislead. Fail it now.
      if (err instanceof EngineNotConfigured) { log("research engine is not configured", { experimentId: e.id, engine: engine.key }); return failRun(e.tenantId, e.id, FAILED); }
      throw err;
    }
    if (!(await withSystem(e.tenantId, (q) => R.saveEngineRef(q, e.tenantId, e.id, engine.key, ref!)))) return;
  }
  try { await engine.run({ tenantId: e.tenantId, experimentId: ref }); }
  catch (err) {
    if (err instanceof EngineNotConfigured || err instanceof EngineNotFound) { log("research engine refused the start", { experimentId: e.id, engine: engine.key }); return failRun(e.tenantId, e.id, FAILED); }
    throw err;
  }
  const begun = await withSystem(e.tenantId, async (q) => {
    if (!(await R.markStarted(q, e.tenantId, e.id, "individual_evaluation", 0))) return false;
    await R.enqueue(q, e.tenantId, { experimentId: e.id, operation: "poll", afterMs: timing.pollMs, maxAttempts: MAX_ATTEMPTS });
    return true;
  });
  // Cancelled while the engine was starting: tell the engine to stop.
  if (!begun) await withSystem(e.tenantId, (q) => R.enqueue(q, e.tenantId, { experimentId: e.id, operation: "cancel", maxAttempts: 3 }));
}

async function complete(e: R.Experiment, engineKey: string, raw: { result: unknown; transcript: unknown }): Promise<void> {
  const v = validateResult(raw?.result);
  if (!v.ok) { log("research engine returned an invalid result", { experimentId: e.id, engine: engineKey, issues: v.issues.map(clean) }); return failRun(e.tenantId, e.id, INCOMPLETE); }
  // The result must say which model produced it; anything else means it isn't this run's.
  if (v.result.runMetadata.modelType !== e.modelType) { log("research engine returned another model's result", { experimentId: e.id, engine: engineKey }); return failRun(e.tenantId, e.id, INCOMPLETE); }
  // It must answer the question asked: the same markets, stakeholder groups, horizon and kind of announcement.
  const off = checkAgainstInputs(e.modelType, e.inputs, e.audience, v.result);
  if (off.length) { log("research engine answered a different question", { experimentId: e.id, engine: engineKey, issues: off }); return failRun(e.tenantId, e.id, INCOMPLETE); }
  // Market: our own figures (cache only) and our own price conversion, read before the experiment is locked.
  const mk = e.modelType === "market" ? e.inputs as MarketInputs : null;
  const figures = mk ? await loadFigures(mk.markets.map((m) => m.countryCode), { cacheOnly: true }) : [];
  const yearlyUsd = mk ? await priceInUsd(mk.product.price, { cacheOnly: true }) : null;
  const failed = await withSystem(e.tenantId, async (q) => {
    const cur = await R.get(q, e.tenantId, e.id, true);
    if (!cur || isFinal(cur.status)) return false;
    const g = (await L.focusGroup(q, e.tenantId, e.id))!;
    const t = checkTranscript(raw?.transcript, { personaKeys: g.snapshot!.personas.map((p) => p.key), rounds: panelView(e.inputs).rounds });
    if (!t.ok) { log("research engine skipped the protocol", { experimentId: e.id, engine: engineKey, issues: t.issues.map(clean) }); return true; }
    const evidence = await L.evidenceFor(q, e.tenantId, e.id);
    const traced = traceClaims(v.result, evidence.map((x) => ({ ref: x.ref, title: x.title, url: x.url, kind: x.kind, publishedAt: x.publishedAt, retrievedAt: x.retrievedAt })));
    const result = mk ? traceMarket(withEnteredPrice(traced, mk, yearlyUsd), evidence, figures) : traced;
    await R.finish(q, e.tenantId, e.id, { status: "complete", result });
    await L.saveTranscript(q, e.tenantId, e.id, t.transcript);
    // Calibration: every prediction saved with an id, for scoring against real results later.
    const predictionId = await L.savePrediction(q, e.tenantId, e.id, predictionOf(e.modelType, result));
    await publish(q, { type: "research.prediction_recorded", payload: { experimentId: e.id, predictionId, modelType: e.modelType } });
    // Cross-model validation against the other models in the same study.
    for (const peer of await L.studyPeers(q, e.tenantId, e.id)) {
      const rows = compareFindings({ modelType: e.modelType, result }, peer);
      await L.saveValidations(q, e.tenantId, e.id, peer.id, rows);
      const conflict = rows.find((r) => r.verdict === "conflict");
      if (conflict) await publish(q, { type: "research.validation_conflict", payload: { experimentId: e.id, otherExperimentId: peer.id, dimension: conflict.dimension } });
    }
    // Credits: what the run used, never more than was held; the rest goes back.
    const price = await tokenPrice(q);
    const used = Math.ceil((result.runMetadata.tokens.total / 1000) * price.credits);
    await refundHeld(q, e.tenantId, e.id, "Research run: unused credits returned", used);
    await publish(q, { type: "research.experiment_completed", payload: { experimentId: e.id, modelType: e.modelType, confidence: result.confidence.level } });
    return false;
  });
  if (failed) await failRun(e.tenantId, e.id, INCOMPLETE);
}

async function poll(e: R.Experiment): Promise<Again> {
  if (isFinal(e.status) || !e.engineKey || !e.engineRef) return;
  const engine = engineByKey(e.engineKey);
  const ref: EngineRef = { tenantId: e.tenantId, experimentId: e.engineRef };
  if (e.startedAt && Date.now() - e.startedAt.getTime() > MAX_RUN_MS) {
    await engine.cancel(ref).catch((err) => log("research engine cancel failed", { experimentId: e.id, error: clean(err) }));
    return failRun(e.tenantId, e.id, TOO_LONG);
  }
  let s;
  try { s = await engine.getStatus(ref); }
  catch (err) {
    if (err instanceof EngineNotFound) { log("research engine lost the run", { experimentId: e.id, engine: engine.key }); return failRun(e.tenantId, e.id, FAILED); }
    throw err;
  }
  if (s.status === "failed") {
    log("research engine reported a failed run", { experimentId: e.id, engine: engine.key, error: clean(s.error) });
    return failRun(e.tenantId, e.id, FAILED);
  }
  if (s.status === "complete") return complete(e, engine.key, await engine.getResults(ref));
  const again = await withSystem(e.tenantId, async (q) => {
    const cur = await R.get(q, e.tenantId, e.id, true);
    if (!cur || isFinal(cur.status)) return false;
    // Never backwards: an out-of-order report can't move the stage or the percent down.
    const status = s.status !== "queued" && statusOrder(s.status) > statusOrder(cur.status) ? s.status : cur.status;
    const percent = Math.max(cur.percent, Math.min(99, Math.max(0, Math.round(s.percent))));
    if (status !== cur.status || percent !== cur.percent) await R.progress(q, e.tenantId, e.id, status, percent);
    return true;
  });
  if (again) return { againMs: timing.pollMs };
}

async function stop(e: R.Experiment): Promise<Again> {
  if (!e.engineKey || !e.engineRef) return;
  await engineByKey(e.engineKey).cancel({ tenantId: e.tenantId, experimentId: e.engineRef });
}

const HANDLERS: Record<Exclude<R.Operation, "ask">, (e: R.Experiment) => Promise<Again>> = { prepare: prep, start, poll, cancel: stop };

/**
 * Scheduled: takes due research jobs one at a time. Each runs inside its experiment's own business; engines and evidence
 * sources are called outside the experiment's lock. A job that throws is retried with back-off; when its tries are used
 * up the run (or the preparation) is failed and any held credits returned.
 */
export async function runResearchJobs(max = 10): Promise<{ done: number; failed: number }> {
  let done = 0, failed = 0;
  for (let i = 0; i < max; i++) {
    const job = await asPlatform((q) => R.claim(q, jobTenants));
    if (!job) break;
    if (await runJob(job)) done++; else failed++;
  }
  return { done, failed };
}

/** Runs one claimed job. True when it worked; a job that throws is retried with back-off, or failed on its last try. */
async function runJob(job: R.Job): Promise<boolean> {
  try {
    if (job.operation === "ask") {
      if (job.chatId) await answerChat(job.tenantId, job.chatId);
      await asPlatform((q) => R.jobDone(q, job.id));
      return true;
    }
    const e = await withSystem(job.tenantId, (q) => R.get(q, job.tenantId, job.experimentId));
    const next = e ? await HANDLERS[job.operation](e) : undefined;
    await asPlatform((q) => (next ? R.jobAgain(q, job.id, next.againMs) : R.jobDone(q, job.id)));
    return true;
  } catch (err) {
    const msg = clean(err);
    log("research job failed", { jobId: job.id, operation: job.operation, attempt: job.attempts, error: msg });
    const final = await asPlatform((q) => R.jobFailed(q, job.id, msg, timing.retryMs));
    if (final && job.operation === "ask") { if (job.chatId) await failChat(job.tenantId, job.chatId); }
    else if (final && job.operation !== "cancel") await failRun(job.tenantId, job.experimentId, FAILED);
    return false;
  }
}

/**
 * Starts an experiment's preparation now instead of at the scheduled worker's next turn. Called in the background after
 * "Build focus group" has answered (Next's after(), the Worker's waitUntil), never while the person's request waits.
 * Only takes the job if it is still waiting for that business's experiment; anything else (another business's id, a job
 * the worker already has) does nothing. Never throws: a failure is left to the job's normal retries, and a Worker cut off
 * mid-way leaves the job "running" for the scheduled worker to take again after R.STALE_RUNNING.
 */
export async function prepareNow(tenantId: string, experimentId: string): Promise<void> {
  if (!UUID_RE.test(tenantId) || !UUID_RE.test(experimentId)) return;
  try {
    const job = await asPlatform((q) => R.claimFor(q, tenantId, experimentId, "prepare"));
    if (job) await runJob(job);
  } catch (err) { log("research prepare couldn't start straight away", { experimentId, error: clean(err) }); }
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A member's buyer profile reaches sales once a marketing lead (or the owner) approves it in the approvals inbox.
// Runs inside the decision's transaction, as the person who decided.
onApproved("buyer_profile", async (q, a, decider) => {
  if (a.experimentId) await sendBuyerProfileIn(q, decider, a.experimentId);
});
