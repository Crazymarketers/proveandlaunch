import "server-only";
import { assertCan, can, ForbiddenError, type Actor } from "@/modules/identity/permissions";
import { listExperiments, MODEL_LABELS, MODEL_TYPES, type ModelType } from "@/modules/research";
import { withTenant } from "@/shared/db/tenant";
import {
  creativeOutcomes, engineAccuracy, insight, learnedChanges, loopFor, ownerSummary, predictionVsReality, signalSources, trackRecord,
  type Insight, type Label, type Dimension, type Result, type SignalSource,
} from "./index";
import { LEARNING_LABEL } from "./labels";
import { manualEntries, MANUAL_DIMENSION_LABEL, MANUAL_MODELS, type ManualEntry } from "./manual-store";
import type { CreativeTable } from "./creatives";

/**
 * The Learning screens' view models. Each assembles one screen from the learning module's own calls, so a page never runs
 * SQL and never sees more than those calls return: aggregates only, no lead, rep, call, email or note.
 */

export { LEARNING_LABEL };

const NOT_FOUND = "That experiment doesn’t exist.";
const modelName = (m: string) => MODEL_LABELS[m as ModelType]?.name ?? "Research model";

/** The loop map's stages in order. */
export const STAGES = [
  { key: "test", label: "Test" }, { key: "buyers", label: "Buyers" }, { key: "outreach", label: "Campaign / Sales" },
  { key: "results", label: "Results" }, { key: "learned", label: "Learned" },
] as const;
type StageKey = (typeof STAGES)[number]["key"];
type StageState = "has_data" | "waiting" | "not_used";

/** How each dimension is shown. */
export const DIMENSION_LABEL: Record<Dimension, string> = {
  top_objection: "Top objection", best_segment: "Best segment", winning_ad: "Winning ad", ...MANUAL_DIMENSION_LABEL,
};
/** How each verdict is shown. */
export const LABEL_TEXT: Record<Label, string> = {
  match: "Match", partial: "Partial", miss: "Miss", waiting: "Waiting for more results", not_used: "Not measured for this model",
};
const SOURCE_WORDS: Record<string, [string, string]> = {
  outcome_tags: ["outcome tag", "outcome tags"], phrases: ["customer phrase", "customer phrases"], meetings: ["meeting", "meetings"],
  contacted: ["contacted lead", "contacted leads"], ad_results: ["ad report", "ad reports"], impressions: ["ad impression", "ad impressions"],
  manual: ["manual entry", "manual entries"],
};
/** "6 outcome tags · 2 customer phrases": what a row or change rests on, in words. Counts only. */
export function basedOnText(basedOn: { source: string; count: number }[]): string {
  return basedOn.map((b) => { const w = SOURCE_WORDS[b.source] ?? [b.source, b.source]; return `${b.count.toLocaleString("en-US")} ${b.count === 1 ? w[0] : w[1]}`; }).join(" · ");
}

/** How each signal source is shown. */
export const SOURCE_LABEL: Record<SignalSource["source"], string> = {
  calls: "Calls", emails: "Emails", replies: "Replies", deals: "Deals", ad_results: "Ad results", manual: "Manual post-launch entries",
};

/** "Buyer panel: 7 of 10 past predictions matched". Used on the Learning page and on new results. */
export function confidenceLine(name: string, matched: number, total: number): string {
  if (!total) return `${name}: no past predictions checked against real results yet`;
  return `${name}: ${matched} of ${total} past prediction${total === 1 ? "" : "s"} matched`;
}

/** Everything the Learning page shows. */
export type LearningPage = {
  label: string;
  canRecordSignal: boolean;
  experiments: { experimentId: string; name: string; modelType: string; modelName: string; lastSignalAt: Date | null; stages: { key: StageKey; label: string; state: StageState }[] }[];
  selected: null | {
    experimentId: string; name: string; modelName: string;
    rows: { dimension: Dimension; dimensionLabel: string; predicted: string | null; actual: string | null; label: Label; labelText: string; basedOn: string }[];
    insight: Insight;
    changes: { id: string; at: Date; text: string; basedOn: string }[];
    manual: { allowed: boolean; entries: Omit<ManualEntry, "createdAt">[] };
    /** Ad tests only: each ad, predicted vs real (empty rows for other models). */
    creatives: CreativeTable;
  };
  trackRecord: { modelType: string; modelName: string; matched: number; partial: number; total: number; line: string; series: { month: string; matched: number; total: number }[] }[];
  changes: { id: string; at: Date; text: string; basedOn: string; experimentId: string | null; experimentName: string | null }[];
  sources: { source: SignalSource["source"]; label: string; count: number; lastSyncedAt: Date | null }[];
};

const unwrap = <T>(r: Result<T>): T => { if (!r.ok) throw new PageRefusal(r.error); return r.data; };
class PageRefusal extends Error {}

/** Experiment names (the brief's opening words) where the person may read the research list; otherwise the model name. */
async function names(actor: Actor): Promise<Map<string, string>> {
  try {
    const r = await listExperiments(actor);
    return new Map(r.ok ? r.data.map((e) => [e.id, e.briefPreview.length > 80 ? e.briefPreview.slice(0, 79).trimEnd() + "…" : e.briefPreview]) : []);
  } catch (e) {
    if (e instanceof ForbiddenError) return new Map();
    throw e;
  }
}

/** The whole Learning page for owners and the marketing department (marketing.insight, checked on the server). */
export async function learningPage(actor: Actor, opts: { experimentId?: string }): Promise<Result<LearningPage>> {
  assertCan(actor, "marketing.insight", { tenantId: actor.tenantId });
  try {
    const [loop, track, sources, allChanges, titles] = await Promise.all([loopFor(actor), trackRecord(actor), signalSources(actor), learnedChanges(actor, {}), names(actor)]);
    const exps = unwrap(loop);
    const nameOf = (id: string, m: string) => titles.get(id) ?? `${modelName(m)} experiment`;
    const experiments = exps.map((e) => ({
      experimentId: e.experimentId, name: nameOf(e.experimentId, e.modelType), modelType: e.modelType, modelName: modelName(e.modelType), lastSignalAt: e.lastSignalAt,
      stages: STAGES.map((s) => ({ key: s.key, label: s.label, state: e.stages[s.key] })),
    }));
    const pick = opts.experimentId ? experiments.find((e) => e.experimentId === opts.experimentId) : experiments[0];
    if (opts.experimentId && !pick) return { ok: false, error: NOT_FOUND };

    let selected: LearningPage["selected"] = null;
    if (pick) {
      const [pvr, ins, ch, cr] = await Promise.all([predictionVsReality(actor, pick.experimentId), insight(actor, pick.experimentId), learnedChanges(actor, { experimentId: pick.experimentId }), creativeOutcomes(actor, pick.experimentId)]);
      const entries = await withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" }, (q) => manualEntries(q, actor.tenantId!, pick.experimentId));
      selected = {
        experimentId: pick.experimentId, name: pick.name, modelName: pick.modelName,
        rows: unwrap(pvr).map((r) => ({ dimension: r.dimension, dimensionLabel: DIMENSION_LABEL[r.dimension], predicted: r.predicted, actual: r.actual, label: r.label, labelText: LABEL_TEXT[r.label], basedOn: basedOnText(r.basedOn) })),
        insight: unwrap(ins),
        changes: unwrap(ch).map((c) => ({ id: c.id, at: c.at, text: c.text, basedOn: basedOnText(c.basedOn) })),
        manual: { allowed: (MANUAL_MODELS as readonly string[]).includes(pick.modelType), entries: entries.map((e) => ({ id: e.id, dimension: e.dimension, actual: e.actual, observation: e.observation, metric: e.metric, value: e.value, observedAt: e.observedAt })) },
        creatives: unwrap(cr),
      };
    }

    const byModel = new Map(unwrap(track).map((r) => [r.modelType, r]));
    const trackRows = MODEL_TYPES.map((m) => {
      const r = byModel.get(m);
      return { modelType: m, modelName: modelName(m), matched: r?.matched ?? 0, partial: r?.partial ?? 0, total: r?.total ?? 0, line: confidenceLine(modelName(m), r?.matched ?? 0, r?.total ?? 0), series: r?.series ?? [] };
    });
    const expName = new Map(experiments.map((e) => [e.experimentId, e.name]));
    return {
      ok: true, message: "Done",
      data: {
        label: LEARNING_LABEL,
        canRecordSignal: can(actor, "learning.record_signal", { tenantId: actor.tenantId }),
        experiments, selected, trackRecord: trackRows,
        changes: unwrap(allChanges).slice(0, 30).map((c) => ({ id: c.id, at: c.at, text: c.text, basedOn: basedOnText(c.basedOn), experimentId: c.experimentId, experimentName: c.experimentId ? expName.get(c.experimentId) ?? null : null })),
        sources: unwrap(sources).map((s) => ({ source: s.source, label: SOURCE_LABEL[s.source], count: s.count, lastSyncedAt: s.lastSyncedAt })),
      },
    };
  } catch (e) {
    if (e instanceof PageRefusal) return { ok: false, error: e.message };
    throw e;
  }
}

/** The owner overview's Learning card. */
export type OwnerCard = { label: string; experimentsRun: number; revenueInfluencedCents: number; trend: { month: string; rate: number | null }[]; direction: "up" | "down" | "flat" | null };
/** The owner overview's Learning card (research.owner_summary). */
export async function ownerCard(actor: Actor): Promise<Result<OwnerCard>> {
  const r = await ownerSummary(actor);
  if (!r.ok) return r;
  const trend = r.data.accuracyByMonth.map((m) => ({ month: m.month, rate: m.total ? m.matched / m.total : null }));
  const known = trend.filter((x) => x.rate !== null);
  const [a, b] = known.slice(-2);
  const direction = !a || !b ? null : b.rate! - a.rate! > 0.05 ? "up" : a.rate! - b.rate! > 0.05 ? "down" : "flat";
  return { ok: true, message: "Done", data: { label: LEARNING_LABEL, experimentsRun: r.data.experimentsRun, revenueInfluencedCents: r.data.revenueInfluencedCents, trend, direction } };
}

/** True when the latest month's match rate is 15 points or more below the month before (both months shown). */
export function worsening(byMonth: { month: string; matchRate: number | null }[]): boolean {
  const [a, b] = byMonth.slice(-2);
  if (!a || !b || a.matchRate === null || b.matchRate === null) return false;
  return a.matchRate - b.matchRate >= 0.15;
}

/** Super admin console: accuracy per engine and pinned version, anonymised (platform.console, checked in engineAccuracy). */
export async function consoleAccuracy(actor: Actor) {
  const rows = await engineAccuracy(actor);
  return rows
    .map((r) => ({ ...r, modelName: modelName(r.modelType), worsening: worsening(r.byMonth) }))
    .sort((x, y) => x.engine.localeCompare(y.engine) || x.modelType.localeCompare(y.modelType) || y.version.localeCompare(x.version));
}
