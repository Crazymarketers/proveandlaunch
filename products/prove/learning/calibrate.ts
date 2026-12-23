/**
 * Prediction vs reality. Each time a signal arrives for an experiment, its predictions are compared again with what really
 * happened and stored in learning.accuracy (per experiment, dimension and segment; '' = all segments). A verdict needs
 * enough evidence: an "actual" shows at MIN_GROUP leads, and match / partial / miss only at SCORE_CONTACTED contacted leads
 * (or SCORE_IMPRESSIONS per ad). Every new verdict publishes learning.accuracy_updated and adds a line to learning.changes.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { publish } from "@/shared/events/outbox";
import { predictionFor, type Prediction } from "@/products/prove/research";
import { adStats, MIN_GROUP, SCORE_CONTACTED, SCORE_IMPRESSIONS, segmentMatches, statsFor, type Stats } from "./aggregate";
import { categorise, CATEGORY_LABEL, type Category } from "./categories";
import { latestManual, MANUAL_MODELS } from "./manual-store";

/** What predictions are compared against reality on. */
export const DIMENSIONS = ["top_objection", "best_segment", "winning_ad", "price_accepted", "best_market"] as const;
/** What a prediction can be checked on, like top objection or best segment. */
export type Dimension = (typeof DIMENSIONS)[number];
/** How a prediction compared with reality. */
export type Label = "match" | "partial" | "miss" | "waiting" | "not_used";
/** One prediction checked against reality, with the sample and the signals it was based on. */
export type Verdict = { dimension: Dimension; segment: string; predicted: string | null; actual: string | null; label: Label; score: number | null; sample: number;
  basedOn: { source: string; count: number }[] };

const SCORE: Record<"match" | "partial" | "miss", number> = { match: 100, partial: 50, miss: 0 };
const scored = (l: Label): l is "match" | "partial" | "miss" => l === "match" || l === "partial" || l === "miss";

function objectionVerdict(p: Prediction, s: Stats, segment = ""): Verdict {
  const predictedCats = p.topObjections.slice(0, 3).map((o) => categorise(o.label));
  const top = s.objections[0];
  const actual = s.objectionLeads >= MIN_GROUP && top ? CATEGORY_LABEL[top.category] : null;
  const basedOn = [{ source: "outcome_tags", count: s.tagged }, { source: "phrases", count: s.phraseCount }];
  if (!p.topObjections.length) return { dimension: "top_objection", segment, predicted: null, actual, label: "not_used", score: null, sample: s.contacted, basedOn };
  const predicted = p.topObjections[0].label;
  if (!actual || s.contacted < SCORE_CONTACTED) return { dimension: "top_objection", segment, predicted, actual, label: "waiting", score: null, sample: s.contacted, basedOn };
  const label: Label = predictedCats[0] === top!.category ? "match" : predictedCats.includes(top!.category) ? "partial" : "miss";
  return { dimension: "top_objection", segment, predicted, actual, label, score: SCORE[label], sample: s.contacted, basedOn };
}

function segmentVerdict(p: Prediction, s: Stats): Verdict {
  const basedOn = [{ source: "meetings", count: s.meetings }, { source: "contacted", count: s.contacted }];
  if (!p.bestSegments.length) return { dimension: "best_segment", segment: "", predicted: null, actual: null, label: "not_used", score: null, sample: s.contacted, basedOn };
  const predicted = p.bestSegments[0];
  const rate = (x: Stats["segments"][number]) => (x.meetings + x.positive / 2) / x.contacted;
  const ranked = s.segments.filter((x) => x.contacted >= MIN_GROUP).sort((a, b) => rate(b) - rate(a));
  const actual = ranked[0]?.segment ?? null;
  if (!actual || s.contacted < SCORE_CONTACTED) return { dimension: "best_segment", segment: "", predicted, actual, label: "waiting", score: null, sample: s.contacted, basedOn };
  const label: Label = segmentMatches(predicted, actual) ? "match" : p.bestSegments.some((b) => segmentMatches(b, actual)) ? "partial" : "miss";
  return { dimension: "best_segment", segment: "", predicted, actual, label, score: SCORE[label], sample: s.contacted, basedOn };
}

function adVerdict(p: Prediction, a: Awaited<ReturnType<typeof adStats>>): Verdict {
  const counted = a.ads.filter((x) => x.impressions >= SCORE_IMPRESSIONS).sort((x, y) => y.ctr - x.ctr);
  const impressions = a.ads.reduce((n, x) => n + x.impressions, 0);
  const basedOn = [{ source: "ad_results", count: a.ads.length }, { source: "impressions", count: impressions }];
  const options = [...p.optionScores].sort((x, y) => y.score - x.score);
  if (!options.length || !a.campaigns) return { dimension: "winning_ad", segment: "", predicted: options[0]?.label ?? null, actual: null, label: "not_used", score: null, sample: impressions, basedOn };
  const predicted = options[0].label;
  if (!counted.length) return { dimension: "winning_ad", segment: "", predicted, actual: null, label: "waiting", score: null, sample: impressions, basedOn };
  const actual = counted[0].optionLabel;
  const label: Label = actual === predicted ? "match" : options[1]?.label === actual ? "partial" : "miss";
  return { dimension: "winning_ad", segment: "", predicted, actual, label, score: SCORE[label], sample: impressions, basedOn };
}

/**
 * Manual-signal dimensions (Reaction and Market): the latest entry a marketing lead logged on the
 * Learning page is the "actual". Accepted price is compared with the option the model scored highest (second best =
 * partial); best market with the predicted best segments. Other models, or no entry yet: waiting / not used.
 */
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9$€£%]+/g, " ").trim();
function manualVerdict(dimension: "price_accepted" | "best_market", p: Prediction, entry: { actual: string; count: number } | undefined): Verdict {
  const basedOn = [{ source: "manual", count: entry?.count ?? 0 }];
  const allowed = (MANUAL_MODELS as readonly string[]).includes(p.modelType);
  const options = [...p.optionScores].sort((x, y) => y.score - x.score).map((o) => o.label);
  const predictedList = dimension === "price_accepted" ? options : p.bestSegments;
  const predicted = predictedList[0] ?? null;
  if (!allowed || !predicted) return { dimension, segment: "", predicted, actual: null, label: "not_used", score: null, sample: 0, basedOn };
  if (!entry) return { dimension, segment: "", predicted, actual: null, label: "waiting", score: null, sample: 0, basedOn };
  const same = (a: string, b: string) => (dimension === "best_market" ? segmentMatches(a, b) : norm(a) === norm(b));
  const label: Label = same(predicted, entry.actual) ? "match" : predictedList.slice(1, 2).some((x) => same(x, entry.actual)) ? "partial" : "miss";
  return { dimension, segment: "", predicted, actual: entry.actual, label, score: SCORE[label], sample: entry.count, basedOn };
}

/** Checks every dimension of an experiment's prediction against what happened. */
export async function verdictsFor(q: Queryable, tenantId: string, experimentId: string): Promise<Verdict[]> {
  const p = await predictionFor(q, experimentId);
  if (!p) return [];
  const s = await statsFor(q, tenantId, experimentId);
  const m = await latestManual(q, tenantId, experimentId);
  const out = [objectionVerdict(p, s), segmentVerdict(p, s), adVerdict(p, await adStats(q, tenantId, experimentId)),
    manualVerdict("price_accepted", p, m.get("price_accepted")), manualVerdict("best_market", p, m.get("best_market"))];
  // Per segment: the top objection where a segment alone has enough results to score.
  const perSeg = (await q.query<{ segment: string }>(`select segment from learning.signals where tenant_id = $1 and experiment_id = $2 and segment <> ''
    group by segment having count(distinct lead_id) filter (where kind <> 'lead_added' and kind <> 'stage_changed') >= $3`, [tenantId, experimentId, SCORE_CONTACTED])).rows;
  for (const { segment } of perSeg) out.push(objectionVerdict(p, await statsFor(q, tenantId, experimentId, segment), segment));
  return out;
}

/** Recomputes and stores the verdicts. Publishes learning.accuracy_updated and logs a change for each new or changed verdict. */
export async function recalibrate(q: Queryable, tenantId: string, experimentId: string): Promise<void> {
  const modelType = (await q.query<{ m: string }>("select model_type m from learning.experiments where tenant_id = $1 and experiment_id = $2", [tenantId, experimentId])).rows[0]?.m;
  if (!modelType) return;
  for (const v of await verdictsFor(q, tenantId, experimentId)) {
    const prev = (await q.query<{ label: Label; score: number | null }>("select label, score from learning.accuracy where tenant_id = $1 and experiment_id = $2 and dimension = $3 and segment = $4",
      [tenantId, experimentId, v.dimension, v.segment])).rows[0];
    await q.query(`insert into learning.accuracy(tenant_id, experiment_id, model_type, dimension, segment, predicted, actual, label, score, sample, scored_at)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, case when $8 in ('match','partial','miss') then now() end)
      on conflict (tenant_id, experiment_id, dimension, segment) do update set predicted = excluded.predicted, actual = excluded.actual, label = excluded.label,
        score = excluded.score, sample = excluded.sample, updated_at = now(),
        scored_at = case when excluded.label in ('match','partial','miss') and (learning.accuracy.label <> excluded.label or learning.accuracy.scored_at is null) then now() else learning.accuracy.scored_at end`,
      [tenantId, experimentId, modelType, v.dimension, v.segment, v.predicted?.slice(0, 300) ?? null, v.actual?.slice(0, 300) ?? null, v.label, v.score, v.sample]);
    if (!scored(v.label) || (prev && prev.label === v.label)) continue;
    await publish(q, { type: "learning.accuracy_updated", payload: { experimentId, modelType, dimension: v.dimension, label: v.label, score: v.score } });
    if (v.segment) continue;
    const what = { top_objection: "top objection", best_segment: "best segment", winning_ad: "winning ad", price_accepted: "accepted price", best_market: "best market" }[v.dimension];
    const word = { match: "matched", partial: "partly matched", miss: "missed" }[v.label];
    await q.query("insert into learning.changes(tenant_id, experiment_id, model_type, dimension, text, based_on) values ($1,$2,$3,$4,$5,$6)",
      [tenantId, experimentId, modelType, v.dimension, `The predicted ${what} (“${(v.predicted ?? "").slice(0, 80)}”) ${word} reality: ${(v.actual ?? "").slice(0, 80)}.`.slice(0, 400), JSON.stringify(v.basedOn)]);
  }
}

// ---------- Grounding: real customer language back to research ----------

/** How many new phrases trigger sending real language back to the research model. */
export const GROUND_EVERY = 5;
/** The most phrases sent back to the research model at once. */
export const GROUND_MAX_PHRASES = 20;

/**
 * Once a model and segment have GROUND_EVERY new phrases for this business, the latest GROUND_MAX_PHRASES go back to the
 * research module (learning.grounding_updated) for that business's personas. The event is in this business's outbox only.
 */
export async function maybeGround(q: Queryable, tenantId: string, modelType: string, segment: string): Promise<void> {
  const total = Number((await q.query<{ n: number }>(`select count(*)::int n from learning.phrases p join learning.experiments e on e.tenant_id = p.tenant_id and e.experiment_id = p.experiment_id
    where p.tenant_id = $1 and e.model_type = $2 and p.segment = $3`, [tenantId, modelType, segment])).rows[0].n);
  await q.query("insert into learning.grounding_state(tenant_id, model_type, segment) values ($1,$2,$3) on conflict do nothing", [tenantId, modelType, segment]);
  const st = (await q.query<{ version: number; phrases_sent: number }>("select version, phrases_sent from learning.grounding_state where tenant_id = $1 and model_type = $2 and segment = $3 for update",
    [tenantId, modelType, segment])).rows[0];
  if (total - st.phrases_sent < GROUND_EVERY) return;
  const rows = (await q.query<{ phrase: string; category: Category }>(`select p.phrase, p.category from learning.phrases p join learning.experiments e on e.tenant_id = p.tenant_id and e.experiment_id = p.experiment_id
    where p.tenant_id = $1 and e.model_type = $2 and p.segment = $3 order by p.at desc, p.id desc limit 200`, [tenantId, modelType, segment])).rows;
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.category, (counts.get(r.category) ?? 0) + 1);
  const seen = new Set<string>();
  const phrases: { text: string; category: string; share: number }[] = [];
  for (const r of rows) {
    const k = r.phrase.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    phrases.push({ text: r.phrase, category: r.category, share: Math.round(((counts.get(r.category) ?? 0) / rows.length) * 100) / 100 });
    if (phrases.length >= GROUND_MAX_PHRASES) break;
  }
  const version = st.version + 1;
  await q.query("update learning.grounding_state set version = $4, phrases_sent = $5, updated_at = now() where tenant_id = $1 and model_type = $2 and segment = $3",
    [tenantId, modelType, segment, version, total]);
  await publish(q, { type: "learning.grounding_updated", payload: { modelType, segment, version, phrases } });
  const top = [...counts].sort((a, b) => b[1] - a[1])[0];
  await q.query("insert into learning.changes(tenant_id, model_type, segment, text, based_on) values ($1,$2,$3,$4,$5)",
    [tenantId, modelType, segment, `Personas${segment ? ` for ${segment}` : ""} now include ${phrases.length} things real customers said. Most common: ${CATEGORY_LABEL[(top?.[0] ?? "other") as Category]}.`.slice(0, 400),
      JSON.stringify([{ source: "phrases", count: total }])]);
}
