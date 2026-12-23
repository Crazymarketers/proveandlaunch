/**
 * Reruns with an improvement (2026-12-10, step 5). From a finished run's results page, the marketing team reruns it
 * with one, two or all three of the suggested improvements, one run per change, with a choice of focus group:
 *
 *  - same: the run's own approved group, for a fair before-and-after. Goes straight to running (queueVariantRun).
 *  - saved: another experiment's approved group (same research model). Also straight to running.
 *  - new: a fresh group built again from the changed brief. It is prepared and waits for approval like any group, so
 *    nothing is charged until it is approved and run.
 *
 * Each rerun keeps the estimate shown before running, so the page can show predicted against actual once it finishes,
 * and finished reruns calibrate later estimates (calibrationFor). The owner or a marketing lead starts reruns; a
 * marketing member's rerun waits as a request until the owner or a lead (never the person who asked) starts it.
 * Credits are estimated and held, the marketing budget applies, and the active-run limit holds, exactly as for any run.
 */
import "server-only";
import { z } from "zod";
import { can, type Actor } from "@/platform/identity";
import { assertWritable } from "@/platform/billing";
import { assertCurrentConsent } from "@/products/prove/disclaimer";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import type { Queryable } from "@/shared/db/client";
import * as R from "./repo";
import * as L from "./layer-repo";
import { checkRunBudget } from "./ports";
import { creditBalance, kindOn, queueVariantRun, variantRunCredits, type Meta } from "./index";
import { newExperimentsAllowed, settings } from "./experiment/common";
import { insightsFrom, type Calibration, type Forecast, type Improvement } from "./insights";
import { applyChange } from "./outcome-target";
import { tx, refuse, ok, type Ctx, type Result } from "./tx";
import { businessView, type ResearchResult } from "./types";

/** Runs going at once per business (the research index's MAX_ACTIVE). */
const MAX_ACTIVE = 3;
const POSITIVE = new Set(["strong_yes", "yes"]);

/** Positive share of a result, as a whole percentage. */
export function positiveShare(r: Pick<ResearchResult, "personaReactions">): number {
  const n = r.personaReactions.length;
  return n ? Math.round((r.personaReactions.filter((p) => POSITIVE.has(p.finalStance)).length / n) * 100) : 0;
}

/**
 * How earlier estimates compared with what happened: the real gains over the promised gains, from finished reruns that
 * promised a gain. Needs at least two, and is kept between 0.2 and 1.5 so one odd run can't swing everything.
 */
export function calibrationFrom(done: { forecast: Forecast; actual: number }[]): Calibration | null {
  const usable = done.filter((d) => d.forecast.expected - d.forecast.now >= 1);
  if (usable.length < 2) return null;
  const promised = usable.reduce((a, d) => a + (d.forecast.expected - d.forecast.now), 0);
  const real = usable.reduce((a, d) => a + Math.max(0, d.actual - d.forecast.now), 0);
  return { factor: Math.max(0.2, Math.min(1.5, real / promised)), runs: usable.length };
}

/** This business's calibration from its finished reruns. */
export async function calibrationFor(q: Queryable, tenantId: string): Promise<Calibration | null> {
  return calibrationFrom((await L.finishedReruns(q, tenantId)).map((x) => ({ forecast: x.forecast, actual: positiveShare(x.result) })));
}

/** One rerun as the results page shows it. */
export type RerunView = {
  id: string; version: string; rank: number; change: string; groupLabel: string; status: "requested" | "declined" | "preparing" | "awaiting_approval" | "running" | "complete" | "failed";
  statusLabel: string; experimentId: string | null; forecast: Forecast; actual: number | null; mine: boolean;
  /** For a request: what starting it costs now, in credits (null when its focus group can't be used any more). */
  cost: number | null;
};
/** Everything the rerun panel needs. */
export type RerunPanel = {
  improvements: Improvement[];
  credits: { same: number | null; saved: Record<string, number> };
  savedGroups: { experimentId: string; label: string; people: number }[];
  reruns: RerunView[];
  can: { start: boolean; ask: boolean };
};

const GROUP_LABELS = { same: "Same focus group", new: "A new focus group", saved: "Another saved focus group" } as const;
const versionName = (i: number) => `Version ${String.fromCharCode(66 + (i % 25))}`; // B, C, D...

function statusOf(r: L.RerunRow, e: R.Experiment | null): { status: RerunView["status"]; label: string } {
  if (r.status === "requested") return { status: "requested", label: "Waiting for the owner or a marketing lead" };
  if (r.status === "declined") return { status: "declined", label: "Not run" };
  const s = e?.status;
  if (s === "complete") return { status: "complete", label: "Finished" };
  if (s === "failed" || s === "cancelled") return { status: "failed", label: "Didn’t finish" };
  if (s === "preparing" || s === "draft") return { status: "preparing", label: "Building the new focus group" };
  if (s === "awaiting_approval" && r.groupChoice === "new") return { status: "awaiting_approval", label: "New focus group waiting for approval" };
  return { status: "running", label: "Running" };
}

async function loadBase(c: Ctx, experimentId: string, lock = false): Promise<{ base: R.Experiment; improvements: Improvement[] }> {
  const base = (await R.get(c.q, c.tenantId, experimentId, lock)) ?? refuse("That experiment doesn’t exist.");
  if (base.status !== "complete" || !base.result) refuse("You can rerun an experiment once it has finished.");
  const insights = insightsFrom(businessView(base.result!), { discussion: await L.storedDiscussion(c.q, c.tenantId, base.id), calibration: await calibrationFor(c.q, c.tenantId) });
  return { base, improvements: insights.improvements };
}

/** The rerun panel for a finished experiment (results view permission). */
export function rerunPanel(actor: Actor, experimentId: string): Promise<Result<RerunPanel>> {
  return tx(actor, async (c) => {
    const { base, improvements } = await loadBase(c, experimentId);
    const groups = await L.savedGroups(c.q, c.tenantId, base.modelType, base.id);
    const saved: Record<string, number> = {};
    for (const g of groups) { const n = await variantRunCredits(c.q, c.tenantId, base.id, g.experimentId); if (n !== null) saved[g.experimentId] = n; }
    const rows = await L.rerunsOf(c.q, c.tenantId, base.id);
    const same = await variantRunCredits(c.q, c.tenantId, base.id);
    const reruns: RerunView[] = [];
    for (const [i, r] of rows.entries()) {
      const e = r.experimentId ? await R.get(c.q, c.tenantId, r.experimentId) : null;
      const st = statusOf(r, e);
      reruns.push({ id: r.id, version: versionName(i), rank: r.rank, change: r.change, groupLabel: GROUP_LABELS[r.groupChoice], status: st.status, statusLabel: st.label,
        experimentId: r.experimentId, forecast: r.forecast, actual: e?.status === "complete" && e.result ? positiveShare(e.result) : null, mine: r.requestedBy === c.userId,
        cost: r.status !== "requested" ? null : r.groupChoice === "new" ? 0 : r.groupChoice === "same" ? same : await variantRunCredits(c.q, c.tenantId, base.id, r.groupFrom!) });
    }
    const t = { tenantId: actor.tenantId };
    return ok({
      improvements, credits: { same, saved },
      savedGroups: groups.filter((g) => saved[g.experimentId] !== undefined).map((g) => ({ experimentId: g.experimentId, people: g.people,
        label: `${g.brief.replace(/\s+/g, " ").slice(0, 70)}${g.brief.length > 70 ? "…" : ""} (${g.approvedAt.toISOString().slice(0, 10)})` })),
      reruns, can: { start: can(actor, "research.rerun.start", t), ask: can(actor, "research.rerun.ask", t) },
    });
  }, "research.results.view");
}

const RerunSchema = z.object({
  /** Which improvements (by rank) to try: one run each. */
  ranks: z.array(z.number().int().min(1).max(10)).min(1, "Pick at least one improvement").max(3).refine((xs) => new Set(xs).size === xs.length, "Pick each improvement once"),
  group: z.enum(["same", "new", "saved"]),
  /** For "saved": the experiment whose approved focus group to use. */
  savedFrom: z.string().uuid().optional(),
  /** The credits the person saw and said yes to (0 for a new focus group: nothing is charged until it's approved and run). */
  acceptedCredits: z.number().int().min(0),
}).strict().refine((x) => x.group !== "saved" || !!x.savedFrom, { message: "Pick the saved focus group to use", path: ["savedFrom"] });
/** What the person chooses when starting a rerun (checked by RerunSchema). */
export type RerunInput = z.input<typeof RerunSchema>;

/** What the chosen reruns cost now, in credits (0 for a new focus group). Null when the group can't be used. */
async function costOf(c: Ctx, base: R.Experiment, group: "same" | "new" | "saved", savedFrom: string | undefined, n: number): Promise<number | null> {
  if (group === "new") return 0;
  if (group === "saved") {
    if (!savedFrom || !(await L.savedGroups(c.q, c.tenantId, base.modelType, base.id, 100)).some((g) => g.experimentId === savedFrom)) return null;
  }
  const one = await variantRunCredits(c.q, c.tenantId, base.id, group === "saved" ? savedFrom : undefined);
  return one === null ? null : one * n;
}

/** Starts one rerun's run (or new focus group) and returns the experiment it became. */
async function launch(c: Ctx, actor: Actor, base: R.Experiment, imp: Improvement, group: "same" | "new" | "saved", savedFrom: string | undefined): Promise<{ experimentId: string; credits: number }> {
  kindOn(actor, base.modelType);
  const next = applyChange({ brief: base.brief, audience: base.audience }, { lever: imp.lever ?? "message", change: imp.change, proposal: imp.proposal ?? imp.change });
  if (group !== "new") return queueVariantRun(c.q, actor, base, next, group === "saved" ? savedFrom : undefined);
  // A new focus group: a child experiment that is prepared (evidence, voices, people) and then waits for approval.
  const id = await R.insert(c.q, c.tenantId, { createdBy: actor.userId, modelType: base.modelType, brief: next.brief, audience: next.audience, inputs: base.inputs,
    studyId: base.studyId, competitors: base.competitors, parentId: base.id });
  await L.setStatus(c.q, c.tenantId, id, "preparing", ["draft"]);
  await R.enqueue(c.q, c.tenantId, { experimentId: id, operation: "prepare", maxAttempts: 3 });
  await publish(c.q, { type: "research.experiment_created", payload: { experimentId: id, modelType: base.modelType } });
  return { experimentId: id, credits: 0 };
}

/** Experiments whose preparation should start straight away (new focus groups), for the caller's after() kick. */
export type RerunStarted = { reruns: string[]; experiments: string[]; prepare: string[]; requested: boolean };

/**
 * Reruns a finished experiment with the chosen improvements. The owner or a lead starts them now; a member's become
 * requests. Refused when the estimate changed since it was shown, or over budget, credits or the active-run limit.
 */
export async function startRerun(actor: Actor, meta: Meta, experimentId: string, input: RerunInput): Promise<Result<RerunStarted>> {
  const s = await settings();
  return tx(actor, async (c) => {
    const p = RerunSchema.parse(input);
    const { base, improvements } = await loadBase(c, experimentId, true);
    const chosen = p.ranks.map((r) => improvements.find((x) => x.rank === r) ?? refuse("That improvement isn’t on this result any more. Reload the page."));
    await assertWritable(c.q, c.tenantId, "team");
    await assertCurrentConsent(c.q, c.tenantId, c.userId);
    const credits = (await costOf(c, base, p.group, p.savedFrom, chosen.length)) ?? refuse(p.group === "saved" ? "That saved focus group can’t be used for this experiment." : "This run has no approved focus group, so it can’t be rerun with the same one.");
    if (credits !== p.acceptedCredits) refuse(`This now costs up to ${credits} credits. Check the estimate and try again.`, "acceptedCredits");
    const startNow = can(actor, "research.rerun.start", { tenantId: actor.tenantId });
    const out: RerunStarted = { reruns: [], experiments: [], prepare: [], requested: !startNow };
    if (startNow) {
      await guardSpend(c, actor, credits, p.group === "new" ? 0 : chosen.length);
      await newExperimentsAllowed(c, actor, base.modelType, chosen.length, s);
    }
    for (const imp of chosen) {
      const run = startNow ? await launch(c, actor, base, imp, p.group, p.savedFrom) : null;
      const id = await L.insertRerun(c.q, c.tenantId, { baseId: base.id, rank: imp.rank, lever: imp.lever ?? null, change: imp.change.slice(0, 300), proposal: imp.proposal?.slice(0, 600) ?? null,
        groupChoice: p.group, groupFrom: p.group === "saved" ? p.savedFrom! : null, forecast: imp.forecast, credits: run?.credits ?? 0, status: startNow ? "started" : "requested",
        experimentId: run?.experimentId ?? null, requestedBy: c.userId, decidedBy: startNow ? c.userId : null });
      out.reruns.push(id);
      if (run) { out.experiments.push(run.experimentId); if (p.group === "new") out.prepare.push(run.experimentId); }
    }
    // The business's wording stays out of the audit log: which improvements, which group and the credits are enough.
    await audit(c.q, { action: startNow ? "research.rerun_started" : "research.rerun_requested", targetType: "research_experiment", targetId: base.id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { ranks: p.ranks, group: p.group, credits, reruns: out.reruns.length } });
    await publish(c.q, { type: startNow ? "research.rerun_started" : "research.rerun_requested", payload: { experimentId: base.id, reruns: out.reruns.length, group: p.group } });
    return ok(out, startNow ? (p.group === "new" ? "Building the new focus group" : `${chosen.length === 1 ? "Rerun" : `${chosen.length} reruns`} started`) : "Sent to the owner and marketing leads to start");
  }, "research.rerun.ask");
}

/** The same limits as any run: one at a time per business, the marketing budget, active runs and the balance. */
async function guardSpend(c: Ctx, actor: Actor, credits: number, runs: number): Promise<void> {
  await c.q.query("select pg_advisory_xact_lock(hashtextextended('research.active:' || $1, 0))", [c.tenantId]);
  if (!runs) return;
  if ((await checkRunBudget(c.q, actor, credits)) === "needs_approval") refuse("This is over your marketing budget. Ask the business owner to raise it, then try again.");
  if ((await R.countActive(c.q, c.tenantId)) + runs > MAX_ACTIVE) refuse(`Your business can have up to ${MAX_ACTIVE} research runs going at once. Wait for one to finish, or try fewer changes.`);
  if ((await creditBalance(c.q, c.tenantId)) < credits) refuse(`This needs up to ${credits} credits and your business doesn’t have enough. Top up and try again.`);
}

const DecideSchema = z.object({ start: z.boolean(), acceptedCredits: z.number().int().min(0) }).strict();

/** The owner or a lead starts (or declines) a member's requested rerun. Nobody decides their own request. */
export async function decideRerun(actor: Actor, meta: Meta, rerunId: string, input: z.input<typeof DecideSchema>): Promise<Result<{ experimentId: string | null; prepare: boolean }>> {
  const s = await settings();
  return tx<{ experimentId: string | null; prepare: boolean }>(actor, async (c) => {
    const p = DecideSchema.parse(input);
    const r = (await L.getRerun(c.q, c.tenantId, rerunId, true)) ?? refuse("That rerun doesn’t exist.");
    if (r.status !== "requested") refuse("That rerun has already been decided. Reload the page.");
    if (r.requestedBy === c.userId) refuse("Someone else needs to decide on a rerun you asked for.");
    if (!p.start) {
      await L.decideRerun(c.q, c.tenantId, r.id, { status: "declined", decidedBy: c.userId });
      await audit(c.q, { action: "research.rerun_declined", targetType: "research_experiment", targetId: r.baseId, ip: meta.ip, userAgent: meta.userAgent, metadata: { rerunId: r.id } });
      return ok({ experimentId: null, prepare: false }, "Rerun not run");
    }
    const { base, improvements } = await loadBase(c, r.baseId, true);
    await assertWritable(c.q, c.tenantId, "team");
    await assertCurrentConsent(c.q, c.tenantId, c.userId);
    const credits = (await costOf(c, base, r.groupChoice, r.groupFrom ?? undefined, 1)) ?? refuse("That focus group can’t be used any more. Decline this rerun and ask for a new one.");
    if (credits !== p.acceptedCredits) refuse(`This now costs up to ${credits} credits. Check the estimate and try again.`, "acceptedCredits");
    await guardSpend(c, actor, credits, r.groupChoice === "new" ? 0 : 1);
    await newExperimentsAllowed(c, actor, base.modelType, 1, s);
    // The improvement as it was asked for (the result's list doesn't change, but the request carries its own words).
    const imp: Improvement = improvements.find((x) => x.rank === r.rank && x.change === r.change)
      ?? { rank: r.rank, change: r.change, why: "", lever: r.lever, proposal: r.proposal, answers: null, forecast: r.forecast };
    const run = await launch(c, actor, base, imp, r.groupChoice, r.groupFrom ?? undefined);
    await L.decideRerun(c.q, c.tenantId, r.id, { status: "started", decidedBy: c.userId, experimentId: run.experimentId, credits: run.credits });
    await audit(c.q, { action: "research.rerun_started", targetType: "research_experiment", targetId: base.id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { rerunId: r.id, group: r.groupChoice, credits, requestedBy: r.requestedBy } });
    await publish(c.q, { type: "research.rerun_started", payload: { experimentId: base.id, reruns: 1, group: r.groupChoice } });
    return ok({ experimentId: run.experimentId, prepare: r.groupChoice === "new" }, r.groupChoice === "new" ? "Building the new focus group" : "Rerun started");
  }, "research.rerun.start");
}
