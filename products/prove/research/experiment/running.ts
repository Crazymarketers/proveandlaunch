/**
 * Starting a run: credits held against the accepted estimate, approval and budget checks, then handed to the job queue.
 * Split out of the research module's index.ts (review 2026-12-20, finding F-102) so a fix to one stage of an
 * experiment can't disturb the others. Other modules still reach it only through products/prove/research/index.ts.
 */
import "server-only";
import { type Actor } from "@/platform/identity";
import { checkRunBudget, latestApprovalFor, recordResearchSpend, submitForApproval } from "@/products/launch/marketing";
import * as Ledger from "@/platform/billing";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { assertCurrentConsent } from "@/products/prove/disclaimer";
import { mediaReadiness, touchMedia } from "../media/store";
import * as R from "../repo";
import * as L from "../layer-repo";
import { modelPaused } from "../limits";
import { mediaIdsOf, isActive, type ExperimentStatus } from "../types";
import { tx, refuse, ok, type Ctx, type Result } from "../tx";
import { MAX_ACTIVE, MAX_ATTEMPTS, Meta, NO_AV_ADS, PAUSED, TOKEN_OP, mediaAnalysisOn, mustGet, settings, statusOf, writable, kindOn } from "./common";
import { computeEstimate } from "./cost";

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
    // sets the budget and is never stopped). The approval is found by this estimate's reference, so pressing run again after the
    // decision goes through, and a changed cost needs a new approval.
    const ref = { module: "research", id: `${e.id}:${est.estimateId}` };
    const last = await latestApprovalFor(c.q, ref);
    const prior = last?.id;
    const budget = await checkRunBudget(c.q, c.actor, est.credits, { approvalId: prior });
    if (!budget.ok) {
      // A request that was turned down or withdrawn is over: pressing run again asks afresh, or nobody would be asked.
      // The new request's reference names the old one, so two clicks still file only one.
      const turnedDown = last?.status === "rejected", again = turnedDown || last?.status === "withdrawn";
      const approvalId = (again ? null : prior) ?? (await submitForApproval(c.q, c.actor, {
        kind: "over_budget_run", title: `Research run over budget (${est.credits} credits)`, experimentId: e.id, credits: est.credits,
        payload: { modelType: e.modelType, credits: est.credits, leftThisMonth: budget.left, personas: est.personas, rounds: est.rounds },
        sourceRef: again ? { ...ref, id: `${ref.id}:${last!.id.slice(0, 8)}` } : ref,
      }, c.userId, meta)) ?? undefined;
      await L.saveEstimate(c.q, c.tenantId, e.id, { ...est, approvalId });
      // Not thrown: the approval request is kept.
      return { ok: false, field: "budget", error: `This run needs up to ${est.credits} credits and your marketing budget has ${budget.left} left this month. ${turnedDown ? "The last request was turned down. " : ""}We've asked a marketing lead to approve it. Run it again once it's approved.` };
    }
    // A request still waiting or turned down didn't allow this run (the budget did), so it isn't recorded as if it had.
    const approved = last?.status === "approved" ? prior : undefined;
    if ((await Ledger.spendableBalance(c.q, c.tenantId)) < est.credits) refuse(`This run needs up to ${est.credits} credits and your business doesn’t have enough. Top up and try again.`);
    await Ledger.addEntry(c.q, { tenantId: c.tenantId, delta: -est.credits, reason: "Research run (held; unused credits come back)", kind: "usage", actorUserId: c.userId,
      op: TOKEN_OP, units: Math.ceil(est.tokens / 1000) });
    await L.saveEstimate(c.q, c.tenantId, e.id, { ...est, approvalId: approved });
    await L.hold(c.q, c.tenantId, e.id, est.credits);
    await recordResearchSpend(c.q, c.actor, { experimentId: e.id, credits: est.credits, approvalId: approved ?? null });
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
export async function mediaReady(c: Ctx, inputs: unknown): Promise<void> {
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
