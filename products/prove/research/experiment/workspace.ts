/**
 * What the research workspace screens read: the experiment, its brief, evidence, focus group, cost and results
 * in one view per screen.
 * Split out of the research module's index.ts (review 2026-12-20, finding F-102) so a fix to one stage of an
 * experiment can't disturb the others. Other modules still reach it only through products/prove/research/index.ts.
 */
import "server-only";
import { assertCan, type Actor } from "@/platform/identity";
import { withTenant } from "@/shared/db/tenant";
import * as L from "../layer-repo";
import * as R from "../repo";
import { researchCredits } from "@/platform/billing";
import { experimentsThisMonth, monthStart, planLimitsFor, type PlanLimits } from "../limits";
import { modelByKey, modelName, RESEARCH_MODELS } from "../models";
import { MODEL_TYPES, STAGES, STATUSES } from "../types";
import { STATUS_LABELS, businessView, isActive, statusOrder, type ExperimentStatus, type ModelType } from "../types";
import { tx, refuse, ok, type Result } from "../tx";
import { ExperimentSummary, mediaAnalysisOn, mustGet, settings, statusOf } from "./common";

// ---------- The research workspace screens ----------

/** The library's search and filters, and which stretch of it to read. Status "running" means any stage of a run. */
export type LibraryFilter = { search?: string; model?: string; status?: string; ids?: string[]; limit?: number; offset?: number };
/** An experiment in the library, with its one-line verdict. */
export type LibraryRow = ExperimentSummary & { verdict: string | null };
/** The library: every experiment of the business, searchable by brief, filtered by model and status. */
export function library(actor: Actor, f: LibraryFilter): Promise<Result<LibraryRow[]>> {
  return tx(actor, async (c) => {
    const text = (f.search ?? "").replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, 100) || undefined;
    const modelType = MODEL_TYPES.find((m) => m === f.model) ?? modelByKey(f.model)?.modelType;
    const status = STATUSES.find((x) => x === f.status);
    return ok((await R.search(c.q, c.tenantId, { text, modelType, status, running: f.status === "running", ids: f.ids?.filter((x) => R.isId(x)) }, Math.min(f.limit ?? 200, 200), Math.max(0, f.offset ?? 0))).map((e) => ({
      id: e.id, modelType: e.modelType, modelName: modelName(e.modelType), briefPreview: e.brief, status: e.status, statusLabel: STATUS_LABELS[e.status],
      percent: e.percent, createdBy: e.createdBy, createdAt: e.createdAt, finishedAt: e.finishedAt, studyId: e.studyId, verdict: e.verdict,
    })));
  });
}

/** Whether a protocol stage is done, running now or still to come. */
export type StageState = "done" | "now" | "next";
/** An experiment's live progress through each protocol stage. */
export type Progress = ExperimentStatus & { id: string; modelType: ModelType; modelName: string; briefPreview: string; stages: { key: string; label: string; state: StageState }[]; resultsReady: boolean;
  /** It got as far as a run, so a stopped or failed one can be run again without building the focus group again. */
  ran: boolean };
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
    return ok({ ...statusOf(e), id: e.id, modelType: e.modelType, modelName: modelName(e.modelType), briefPreview: e.brief.slice(0, 160), stages, resultsReady: e.status === "complete",
      ran: R.gotToRun(e, await L.focusGroup(c.q, c.tenantId, e.id)) });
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
    const from = monthStart();
    const counts = await R.countsByModel(q, tenantId, from);
    const total = (k: "all" | "recent" | "running") => counts.reduce((n, x) => n + x[k], 0);
    const credits = await researchCredits(q, tenantId, from, new Date(Date.now() + 60_000));
    return ok({
      experimentsThisMonth: total("recent"), experimentsAllTime: total("all"), creditsThisMonth: credits,
      running: total("running"),
      byModel: RESEARCH_MODELS.map((m) => ({ name: m.name, question: m.question, count: counts.find((x) => x.modelType === m.modelType)?.all ?? 0 })),
      recent: (await R.list(q, tenantId, 5)).map((e) => ({ id: e.id, modelType: e.modelType, modelName: modelName(e.modelType), briefPreview: e.brief, status: e.status, statusLabel: STATUS_LABELS[e.status],
        percent: e.percent, createdBy: e.createdBy, createdAt: e.createdAt, finishedAt: e.finishedAt, studyId: e.studyId })),
    });
  });
}
