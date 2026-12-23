/**
 * Desired-outcome mode. The marketing team sets a target on a finished experiment. Each round the platform proposes up
 * to three changes (from the latest best version's recommendations), shows the credit estimate, and runs them only
 * after a marketing lead says yes: one experiment per change. When a round's runs finish they are measured against the
 * target; the best version carries forward. It stops when the target is reached, when progress flattens, or at the
 * plan's round limit, and explains what worked.
 *
 * Rounds are moved along when someone opens the goal (settle), inside that business's own transaction.
 */
import "server-only";
import { z } from "zod";
import { can, type Actor } from "@/platform/identity";
import { assertWritable } from "@/platform/billing";
import { assertCurrentConsent } from "@/products/prove/disclaimer";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import * as R from "./repo";
import * as O from "./repo-outcomes";
import { checkRunBudget, planRoundLimit } from "./ports";
import { creditBalance, queueVariantRun, variantRunCredits } from "./index";
import { newExperimentsAllowed, settings } from "./experiment/common";
import { tx, refuse, ok, type Ctx, type Result } from "./tx";
import { isFinal, type Lever, type Status } from "./types";
import {
  CHANGES_PER_ROUND, LEVER_LABELS, STOP_LABELS, TargetSchema, applyChange, describeTarget, measurable, measure, proposeChanges, stopReason, summarise,
  type StopReason, type Target,
} from "./outcome-target";
import type { Meta } from "./index";

/** Runs going at once per business: the same limit as any other run (research index MAX_ACTIVE). */
const MAX_ACTIVE = 3;
const NOT_FOUND = "That target doesn’t exist.";

/** One variant tried for a goal, with its measured result. */
export type VariantView = {
  id: string; round: number; lever: Lever | null; leverLabel: string; change: string; proposal: string; included: boolean;
  experimentId: string | null; experimentStatus: Status | null; value: number | null; display: string | null; met: boolean | null; delta: number | null; best: boolean;
};
/** One round of a goal and its variants. */
export type RoundView = { round: number; status: O.RoundStatus; estimateCredits: number; approvedAt: Date | null; variants: VariantView[] };
/** A desired-outcome goal with every round, the best variant and where it stands. */
export type GoalView = {
  goalId: string; experimentId: string; target: Target; targetText: string; status: O.GoalStatus; statusLabel: string; maxRounds: number;
  roundsDone: number; rounds: RoundView[]; pending: RoundView | null; best: VariantView | null; summary: ReturnType<typeof summarise> | null; finishedNote: string | null;
  canRun: boolean; canApprove: boolean;
};

/** Up to this many credits for a round of `n` changes on `base` (one run each, same panel as the base run). */
async function roundCredits(c: Ctx, base: R.Experiment, n: number): Promise<number | null> {
  const one = await variantRunCredits(c.q, c.tenantId, base.id);
  return one === null ? null : one * n;
}

/** Measures a finished experiment against the goal's target and stores it on the variant. */
async function measureInto(c: Ctx, target: Target, v: O.Variant): Promise<void> {
  const e = v.experimentId ? await R.get(c.q, c.tenantId, v.experimentId) : null;
  if (!e || e.status !== "complete" || !e.result) return O.measureVariant(c.q, c.tenantId, v.id, { measured: null, progress: null, met: null, display: e?.status === "complete" ? null : "Run didn’t finish" });
  const m = measure(target, e.result);
  await O.measureVariant(c.q, c.tenantId, v.id, m.ok ? { measured: m.value, progress: m.progress, met: m.met, display: m.display } : { measured: null, progress: null, met: null, display: m.reason.slice(0, 200) });
}

/** The round table's own limit (migration 0042). Rounds that didn't finish use up a number but not the plan's rounds. */
const LAST_ROUND = 10;

/** The changes and runs that count: every variant whose run finished. The rest say nothing about whether a change works. */
async function finishedRuns(c: Ctx, vs: O.Variant[]): Promise<Set<string>> {
  const done = new Set(await R.completeOf(c.q, c.tenantId, vs.flatMap((v) => (v.experimentId ? [v.experimentId] : []))));
  return new Set(vs.filter((v) => v.experimentId && done.has(v.experimentId)).map((v) => v.id));
}

/** The next round's changes, from the best version so far. False when there is nothing new left to try. */
async function propose(c: Ctx, goal: O.Goal, roundNo: number, proposedBy: string | null): Promise<boolean> {
  const vs = await O.variants(c.q, c.tenantId, goal.id);
  const best = vs.find((v) => v.id === goal.bestVariantId) ?? vs[0];
  const be = best?.experimentId ? await R.get(c.q, c.tenantId, best.experimentId) : null;
  if (!be?.result) return false;
  // Tried means its run finished, or the team unticked it. A change whose run failed or was stopped can be tried again.
  const counted = await finishedRuns(c, vs);
  const tried = vs.filter((v) => counted.has(v.id) || !v.included).map((v) => v.change ?? "").filter(Boolean);
  if (roundNo > LAST_ROUND) return false;
  const changes = proposeChanges(be.result, tried, CHANGES_PER_ROUND);
  if (!changes.length) return false;
  const credits = await roundCredits(c, be, changes.length);
  if (credits === null) return false;
  const roundId = await O.insertRound(c.q, c.tenantId, { goalId: goal.id, round: roundNo, status: "proposed", estimateCredits: credits, proposedBy });
  for (const ch of changes) await O.insertVariant(c.q, c.tenantId, { goalId: goal.id, roundId, lever: ch.lever, change: ch.change, proposal: ch.proposal, parentVariantId: best.id, experimentId: null });
  return true;
}

async function finish(c: Ctx, goal: O.Goal, status: StopReason | "stopped", roundsDone: number) {
  await O.finishGoal(c.q, c.tenantId, goal.id, status);
  for (const r of await O.rounds(c.q, c.tenantId, goal.id)) if (r.status === "proposed") await O.setRound(c.q, c.tenantId, r.id, { status: "cancelled" });
  await publish(c.q, { type: "research.outcome_finished", payload: { goalId: goal.id, status, rounds: roundsDone } });
}

/** After the last run of a round finishes: measure, pick the best, then stop or propose the next round. */
async function settle(c: Ctx, goalId: string): Promise<void> {
  const goal = await O.getGoal(c.q, c.tenantId, goalId, true);
  if (!goal || goal.status !== "active") return;
  const rs = await O.rounds(c.q, c.tenantId, goal.id);
  const running = rs.find((r) => r.status === "running");
  if (!running) return;
  const vs = (await O.variants(c.q, c.tenantId, goal.id)).filter((v) => v.roundId === running.id && v.included && v.experimentId);
  for (const v of vs) {
    const e = await R.get(c.q, c.tenantId, v.experimentId!);
    if (e && !isFinal(e.status)) return; // still going
  }
  for (const v of vs) await measureInto(c, goal.target, v);
  await O.setRound(c.q, c.tenantId, running.id, { status: "complete" });
  await publish(c.q, { type: "research.outcome_round_completed", payload: { goalId: goal.id, round: running.round } });

  // Best so far, and the best after each completed round (for "has it flattened?").
  const all = await O.variants(c.q, c.tenantId, goal.id);
  // A round where no run finished measured nothing: counting it would call two failures "flattened out".
  const counted = await finishedRuns(c, all);
  const done = (await O.rounds(c.q, c.tenantId, goal.id)).filter((r) => r.status === "complete" && all.some((v) => v.roundId === r.id && counted.has(v.id))).sort((a, b) => a.round - b.round);
  const history: number[] = [];
  let best: O.Variant | null = null;
  for (const r of done) {
    for (const v of all.filter((x) => x.roundId === r.id && x.progress !== null)) if (!best || v.progress! > best.progress!) best = v;
    history.push(best?.progress ?? -Infinity);
  }
  if (best && best.id !== goal.bestVariantId) await O.setBest(c.q, c.tenantId, goal.id, best.id);
  const roundsDone = done.filter((r) => r.round > 0).length;
  const stop = stopReason(history, !!best?.met, roundsDone, goal.maxRounds);
  if (stop) return finish(c, { ...goal, bestVariantId: best?.id ?? goal.bestVariantId }, stop, roundsDone);
  if (!(await propose(c, { ...goal, bestVariantId: best?.id ?? goal.bestVariantId }, running.round + 1, null))) await finish(c, goal, "flattened", roundsDone);
}

const StartSchema = z.object({ target: TargetSchema }).strict();

/** Sets a target on a finished experiment: measures where it stands now, and proposes the first round of changes. */
export function startOutcome(actor: Actor, meta: Meta, experimentId: string, input: z.input<typeof StartSchema>): Promise<Result<{ goalId: string }>> {
  return tx(actor, async (c) => {
    const { target } = StartSchema.parse(input);
    const e = (await R.get(c.q, c.tenantId, experimentId, true)) ?? refuse("That experiment doesn’t exist.");
    if (e.status !== "complete" || !e.result) refuse("You can set a desired outcome once the run has finished.");
    await assertWritable(c.q, c.tenantId, "team");
    await assertCurrentConsent(c.q, c.tenantId, c.userId);
    const why = measurable(target, e.result!);
    if (why) refuse(why, "target");
    if ((await O.goalsFor(c.q, c.tenantId, e.id)).some((g) => g.status === "active")) refuse("This experiment already has a target in progress. Stop it first to set a new one.");
    const maxRounds = await planRoundLimit(c.q, c.tenantId);
    const goalId = await O.insertGoal(c.q, c.tenantId, { experimentId: e.id, createdBy: c.userId, target, maxRounds });
    const round0 = await O.insertRound(c.q, c.tenantId, { goalId, round: 0, status: "complete", estimateCredits: 0, proposedBy: c.userId });
    const v0 = await O.insertVariant(c.q, c.tenantId, { goalId, roundId: round0, lever: null, change: null, proposal: null, parentVariantId: null, experimentId: e.id });
    const goal = (await O.getGoal(c.q, c.tenantId, goalId))!;
    await measureInto(c, target, (await O.variants(c.q, c.tenantId, goalId))[0]);
    await O.setBest(c.q, c.tenantId, goalId, v0);
    // The business's target wording stays out of the audit log; the kind of target is enough.
    await audit(c.q, { action: "research.outcome_started", targetType: "research_outcome", targetId: goalId, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { experimentId: e.id, kind: target.kind, maxRounds } });
    await publish(c.q, { type: "research.outcome_started", payload: { goalId, experimentId: e.id, kind: target.kind } });
    const start = (await O.variants(c.q, c.tenantId, goalId))[0];
    if (start.met) await finish(c, { ...goal, bestVariantId: v0 }, "reached", 0);
    else if (!(await propose(c, { ...goal, bestVariantId: v0 }, 1, c.userId))) await finish(c, goal, "flattened", 0);
    return ok({ goalId }, "Target set");
  }, "research.outcome.run");
}

const ApproveSchema = z.object({
  round: z.number().int().min(1).max(10),
  /** The changes to run (the others are unticked). */
  keep: z.array(z.string().uuid()).min(1, "Tick at least one change to try").max(CHANGES_PER_ROUND),
  /** Edited wording for a change, by variant id. */
  proposals: z.record(z.string().uuid(), z.string().transform((s) => s.replace(/[\u0000-\u001F\u007F]/g, " ").trim()).pipe(z.string().min(3, "Each change needs a few words").max(600))).default({}),
  /** The estimate the person saw and said yes to. */
  acceptedCredits: z.number().int().min(0),
}).strict();

/** A marketing lead says yes to the proposed round: each ticked change becomes its own run. */
export async function approveRound(actor: Actor, meta: Meta, goalId: string, input: z.input<typeof ApproveSchema>): Promise<Result<{ round: number; experiments: string[] }>> {
  const s = await settings();
  return tx(actor, async (c) => {
    const p = ApproveSchema.parse(input);
    const goal = (await O.getGoal(c.q, c.tenantId, goalId, true)) ?? refuse(NOT_FOUND);
    if (goal.status !== "active") refuse("This target has finished. Set a new one to keep going.");
    const round = (await O.rounds(c.q, c.tenantId, goal.id)).find((r) => r.round === p.round && r.status === "proposed") ?? refuse("That round isn’t waiting for a yes. Reload the page.");
    const vs = (await O.variants(c.q, c.tenantId, goal.id)).filter((v) => v.roundId === round.id);
    if (p.keep.some((id) => !vs.some((v) => v.id === id)) || Object.keys(p.proposals).some((id) => !vs.some((v) => v.id === id))) refuse("Those changes aren’t part of this round. Reload the page.");
    await assertWritable(c.q, c.tenantId, "team");
    await assertCurrentConsent(c.q, c.tenantId, c.userId);
    const parent = vs[0]?.parentVariantId ? (await O.variants(c.q, c.tenantId, goal.id)).find((v) => v.id === vs[0].parentVariantId) : null;
    const base = parent?.experimentId ? await R.get(c.q, c.tenantId, parent.experimentId) : null;
    if (!base) refuse("The version these changes build on is missing. Stop this target and set a new one.");
    // Serialise per business (the same lock as any run), so two clicks can't both pass the limits or spend the same credits.
    await c.q.query("select pg_advisory_xact_lock(hashtextextended('research.active:' || $1, 0))", [c.tenantId]);
    await newExperimentsAllowed(c, actor, base!.modelType, p.keep.length, s);
    const credits = (await roundCredits(c, base!, p.keep.length)) ?? refuse("The run these changes build on has no approved focus group, so it can’t be varied.");
    if (credits !== p.acceptedCredits) refuse(`This round now costs up to ${credits} credits. Check the estimate and say yes again.`, "acceptedCredits");
    if ((await checkRunBudget(c.q, actor, credits)) === "needs_approval") refuse("This round is over your marketing budget. Ask the business owner to raise it, then try again.");
    if ((await R.countActive(c.q, c.tenantId)) + p.keep.length > MAX_ACTIVE)
      refuse(`Your business can have up to ${MAX_ACTIVE} research runs going at once. Wait for one to finish, or try fewer changes.`);
    if ((await creditBalance(c.q, c.tenantId)) < credits) refuse(`This round needs up to ${credits} credits and your business doesn’t have enough. Top up and try again.`);
    const experiments: string[] = [];
    for (const v of vs) {
      const included = p.keep.includes(v.id);
      const proposal = p.proposals[v.id] ?? v.proposal ?? v.change ?? "";
      if (!included) { await O.updateVariant(c.q, c.tenantId, v.id, { included: false }); continue; }
      const next = applyChange({ brief: base!.brief, audience: base!.audience }, { lever: v.lever ?? "message", change: v.change ?? proposal, proposal });
      const run = await queueVariantRun(c.q, actor, base!, next);
      await O.updateVariant(c.q, c.tenantId, v.id, { included: true, proposal, experimentId: run.experimentId });
      experiments.push(run.experimentId);
    }
    await O.setRound(c.q, c.tenantId, round.id, { status: "running", estimateCredits: credits, approvedBy: c.userId });
    await audit(c.q, { action: "research.outcome_round_approved", targetType: "research_outcome", targetId: goal.id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { round: p.round, variants: experiments.length, credits } });
    await publish(c.q, { type: "research.outcome_round_started", payload: { goalId: goal.id, round: p.round, variants: experiments.length, credits } });
    return ok({ round: p.round, experiments }, `Round ${p.round} started`);
  }, "research.outcome.approve_round");
}

/** Stops working towards the target. Runs already going finish, but nothing new is proposed or charged. */
export function stopOutcome(actor: Actor, meta: Meta, goalId: string): Promise<Result<undefined>> {
  return tx(actor, async (c) => {
    const goal = (await O.getGoal(c.q, c.tenantId, goalId, true)) ?? refuse(NOT_FOUND);
    if (goal.status !== "active") refuse("This target has already finished.");
    const done = (await O.rounds(c.q, c.tenantId, goal.id)).filter((r) => r.status === "complete").length - 1;
    await finish(c, goal, "stopped", Math.max(0, done));
    await audit(c.q, { action: "research.outcome_stopped", targetType: "research_outcome", targetId: goal.id, ip: meta.ip, userAgent: meta.userAgent, metadata: {} });
    return ok(undefined, "Stopped");
  }, "research.outcome.run");
}

/** The goal with every round, the proposed round (if any) and the summary. Moves a finished round along first. */
export function getOutcome(actor: Actor, goalId: string): Promise<Result<GoalView>> {
  return tx(actor, async (c) => {
    await settle(c, goalId);
    const goal = (await O.getGoal(c.q, c.tenantId, goalId)) ?? refuse(NOT_FOUND);
    const rs = await O.rounds(c.q, c.tenantId, goal.id);
    const vs = await O.variants(c.q, c.tenantId, goal.id);
    const statuses = new Map<string, Status>();
    for (const v of vs) if (v.experimentId) { const e = await R.get(c.q, c.tenantId, v.experimentId); if (e) statuses.set(v.experimentId, e.status); }
    const byId = new Map(vs.map((v) => [v.id, v]));
    const roundOf = new Map(rs.map((r) => [r.id, r.round]));
    const view = (v: O.Variant): VariantView => {
      const parent = v.parentVariantId ? byId.get(v.parentVariantId) : undefined;
      const delta = v.progress !== null && parent?.progress !== null && parent?.progress !== undefined ? Math.round((v.progress - parent.progress) * 10) / 10 : null;
      return {
        id: v.id, round: roundOf.get(v.roundId) ?? 0, lever: v.lever, leverLabel: v.lever ? LEVER_LABELS[v.lever] : "Starting version", change: v.change ?? "Your original run",
        proposal: v.proposal ?? "", included: v.included, experimentId: v.experimentId, experimentStatus: v.experimentId ? statuses.get(v.experimentId) ?? null : null,
        value: v.measured, display: v.display, met: v.met, delta, best: v.id === goal.bestVariantId,
      };
    };
    const rounds: RoundView[] = rs.map((r) => ({ round: r.round, status: r.status, estimateCredits: r.estimateCredits, approvedAt: r.approvedAt, variants: vs.filter((v) => v.roundId === r.id).map(view) }));
    const measured = rounds.filter((r) => r.round > 0 && r.status === "complete" && r.variants.some((v) => v.experimentStatus === "complete"));
    const tried = measured.flatMap((r) => r.variants.filter((v) => v.included && v.experimentStatus === "complete"));
    const finished = goal.status !== "active";
    const roundsDone = measured.length;
    const best = goal.bestVariantId && byId.get(goal.bestVariantId) ? view(byId.get(goal.bestVariantId)!) : null;
    const summary = tried.length ? summarise(tried.filter((v) => v.lever).map((v) => ({ lever: v.lever!, change: v.change, delta: v.delta }))) : null;
    const finishedNote = !finished ? null : goal.status === "reached"
      ? (best && best.round > 0 ? `Reached in round ${best.round} with “${best.change}”.` : "Your original run already meets this target.")
      : goal.status === "flattened" ? "The last changes moved the result by less than 2 points, or there were no new changes left to try."
      : goal.status === "limit" ? `Your plan allows ${goal.maxRounds} rounds. The best version so far is below.` : "Your team stopped this target.";
    return ok({
      goalId: goal.id, experimentId: goal.experimentId, target: goal.target, targetText: describeTarget(goal.target), status: goal.status,
      statusLabel: goal.status === "active" ? "In progress" : STOP_LABELS[goal.status], maxRounds: goal.maxRounds, roundsDone, rounds,
      pending: rounds.find((r) => r.status === "proposed") ?? null, best, summary, finishedNote,
      canRun: can(actor, "research.outcome.run", { tenantId: actor.tenantId }), canApprove: can(actor, "research.outcome.approve_round", { tenantId: actor.tenantId }),
    });
  }, "research.results.view");
}

/** Targets set on one experiment, newest first: for the results page's "Set a desired outcome" link. */
export function outcomesFor(actor: Actor, experimentId: string): Promise<Result<{ goalId: string; status: O.GoalStatus; targetText: string; createdAt: Date }[]>> {
  return tx(actor, async (c) => ok((await O.goalsFor(c.q, c.tenantId, experimentId)).map((g) => ({ goalId: g.id, status: g.status, targetText: describeTarget(g.target), createdAt: g.createdAt }))),
    "research.results.view");
}


