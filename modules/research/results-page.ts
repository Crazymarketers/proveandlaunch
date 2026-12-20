/**
 * Everything the results page needs about one experiment, in one call: the experiment's status (the page shows
 * progress or the failure until it is complete), the business view of the result (never engine names or our cost),
 * targets set on it, and what the signed-in person may do. Checked on the server with research.results.view.
 */
import "server-only";
import { can, type Actor } from "@/modules/identity/permissions";
import * as R from "./repo";
import * as O from "./repo-outcomes";
import * as L from "./layer-repo";
import { insightsFrom, type Insights } from "./insights";
import { calibrationFor } from "./reruns";
import { describeTarget } from "./outcome-target";
import { tx, refuse, ok, type Result } from "./tx";
import { MODEL_LABELS, STATUS_LABELS, businessView, type BusinessResult, type ModelType, type Status } from "./types";

/** Everything the results page needs about one experiment, in one shape. */
export type ResultsPage = {
  experiment: { id: string; modelType: ModelType; modelName: string; brief: string; status: Status; statusLabel: string; percent: number; error: string | null;
    createdAt: Date; finishedAt: Date | null; parentId: string | null };
  result: BusinessResult | null;
  /** Biases, research limits and up to three improvements with an estimate (insights.ts). Null until complete. */
  insights: Insights | null;
  goals: { goalId: string; status: O.GoalStatus; targetText: string }[];
  can: { followUp: boolean; outcome: boolean; chat: boolean; sendToSales: boolean; approveAdCopy: boolean };
};

/** Everything the experiment results page shows (research workspace permission). */
export function resultsPage(actor: Actor, experimentId: string): Promise<Result<ResultsPage>> {
  return tx(actor, async (c) => {
    const e = (await R.get(c.q, c.tenantId, experimentId)) ?? refuse("That experiment doesn’t exist.");
    const goals = (await O.goalsFor(c.q, c.tenantId, e.id)).map((g) => ({ goalId: g.id, status: g.status, targetText: describeTarget(g.target) }));
    const t = { tenantId: actor.tenantId };
    const result = e.status === "complete" && e.result ? businessView(e.result) : null;
    const insights = result ? insightsFrom(result, { discussion: await L.storedDiscussion(c.q, c.tenantId, e.id), calibration: await calibrationFor(c.q, c.tenantId) }) : null;
    return ok({
      experiment: { id: e.id, modelType: e.modelType, modelName: MODEL_LABELS[e.modelType]?.name ?? "Research", brief: e.brief, status: e.status, statusLabel: STATUS_LABELS[e.status],
        percent: e.percent, error: e.error, createdAt: e.createdAt, finishedAt: e.finishedAt, parentId: e.parentId ?? null },
      result,
      insights,
      goals,
      can: {
        followUp: can(actor, "research.workspace", t), outcome: can(actor, "research.outcome.run", t), chat: can(actor, "research.chat", t),
        sendToSales: can(actor, "marketing.approve", t), approveAdCopy: can(actor, "research.ad_copy.approve", t),
      },
    });
  }, "research.results.view");
}
