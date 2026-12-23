/**
 * Desired-outcome mode: running variants of an experiment toward a target result.
 * Split out of the research module's index.ts (review 2026-12-20, finding F-102) so a fix to one stage of an
 * experiment can't disturb the others. Other modules still reach it only through products/prove/research/index.ts.
 */
import "server-only";
import { type Actor } from "@/platform/identity";
import { recordResearchSpend } from "@/products/launch/marketing";
import * as Ledger from "@/platform/billing";
import type { Queryable } from "@/shared/db/client";
import { publish } from "@/shared/events/outbox";
import * as R from "../repo";
import * as L from "../layer-repo";
import { refuse } from "../tx";
import { MAX_ATTEMPTS, TOKEN_OP, settings, kindOn } from "./common";
import { computeEstimate } from "./cost";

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

/**
 * The credits a business can spend now, for the check just before a rerun or a round is charged. Takes the spend lock
 * for the rest of the transaction (finding S-025), so call it only where the charge follows.
 */
export async function creditBalance(q: Queryable, tenantId: string): Promise<number> {
  return Ledger.spendableBalance(q, tenantId);
}
