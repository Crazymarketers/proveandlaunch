/**
 * Creating, editing, listing, copying and cancelling experiments, with the plan and model checks before anything
 * is saved.
 * Split out of the research module's index.ts (review 2026-12-20, finding F-102) so a fix to one stage of an
 * experiment can't disturb the others. Other modules still reach it only through products/prove/research/index.ts.
 */
import "server-only";
import { z } from "zod";
import { type Actor } from "@/platform/identity";
import { assertWritable } from "@/platform/billing";
import * as Ledger from "@/platform/billing";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { assertCurrentConsent } from "@/products/prove/disclaimer";
import { ImageRefused, assetsBelong, purgeExpiredAdImages, storeAdImage, touchAssets } from "../ad-images";
import { mediaBelongs, touchMedia } from "../media/store";
import * as R from "../repo";
import * as L from "../layer-repo";
import { experimentsThisMonth, modelPaused, planLimitsFor } from "../limits";
import { CreateExperimentSchema, MODEL_LABELS, STATUS_LABELS, businessView, isFinal, type BusinessResult, type ExperimentStatus, type ModelType } from "../types";
import { tx, refuse, ok, assertStorageReady, type Result } from "../tx";
import { ExperimentSummary, HOURLY_LIMIT, Meta, NOT_FOUND, NO_AV_ADS, PAUSED, asPlatform, auditShape, mediaAnalysisOn, mustGet, settings, statusOf, writable, kindOn } from "./common";
import { mediaReady } from "./running";
import { refundHeld } from "./cost";

// ---------- Experiments ----------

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
      if ((await Ledger.spendableBalance(c.q, c.tenantId)) < fee) refuse("Your business doesn’t have enough credits to prepare this research. Top up and try again.");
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
