/**
 * The learning module closes the loop: sales and ad results (events only) → per-experiment numbers → prediction vs reality
 * → accuracy per model, business and segment → real customer language back to that business's personas.
 *
 * - Everything is per business (row-level security; consumers run inside the event's own business). Nothing is shared
 *   between businesses; the super admin sees only scores per engine, and only where 3 or more businesses contribute.
 * - Marketing sees summaries only: no lead, rep, call or email. A summary needs MIN_GROUP leads behind it.
 * - Salespeople can't call any of this (server check) and can't read learning tables (RLS).
 */
import "server-only";
import { assertCan, type Actor, type Permission } from "@/modules/identity/permissions";
import { adCreatives, predictionFor, enginesForConsole } from "@/modules/research";
import { usageByOp } from "@/modules/billing/ledger";
import { priceBook } from "@/modules/admin/price-book";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { registerConsumer } from "@/shared/events/consume";
import type { DeliveredEvent, EventType } from "@/shared/events/contracts";
import { adStats, MIN_GROUP, statsFor, statsSummaryMany } from "./aggregate";
import { maybeGround, recalibrate, verdictsFor, type Dimension, type Label } from "./calibrate";
import { categorise, categoryOfOutcome, CATEGORY_LABEL, type Category } from "./categories";
import { manualTotals } from "./manual-store";
import { creativeTable, type CreativeTable } from "./creatives";

/** What every learning command returns: a message on success, or an error the screen can show. */
export type Result<T = undefined> = { ok: true; message: string; data: T } | { ok: false; error: string };
const ok = <T>(data: T): Result<T> => ({ ok: true, message: "Done", data });
const NOT_FOUND = "That experiment doesn’t exist.";
class Refusal extends Error {}

async function tx<T>(actor: Actor, perm: Permission, fn: (q: Queryable, tenantId: string) => Promise<T>): Promise<Result<T>> {
  assertCan(actor, perm, { tenantId: actor.tenantId });
  try {
    return ok(await withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" }, (q) => fn(q, actor.tenantId!)));
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, error: e.message };
    throw e;
  }
}
const isId = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
async function mustExist(q: Queryable, experimentId: string) {
  if (!isId(experimentId)) throw new Refusal(NOT_FOUND);
  const p = await predictionFor(q, experimentId);
  if (!p) throw new Refusal(NOT_FOUND);
  return p;
}
const OUTCOME_LABEL: Record<string, string> = { interested: "Interested", too_expensive: "Too expensive", not_now: "Not now", wrong_fit: "Wrong fit" };
const rate = (n: number, d: number) => (d ? n / d : 0);

// ---------- Marketing: funnel and summarised insight ----------

/** One experiment's funnel: leads, contacts, meetings, deals, rates and accuracy. */
export type FunnelRow = {
  experimentId: string; modelType: string; leads: number; contacted: number; meetings: number; dealsWon: number; revenueCents: number;
  contactRate: number; positiveReplyRate: number; winRate: number; accuracy: number | null;
};
/** Experiments → leads → meetings → deals → revenue, per experiment, with prediction accuracy (average score, if scored). */
export function experimentFunnel(actor: Actor): Promise<Result<FunnelRow[]>> {
  return tx(actor, "marketing.insight", async (q, t) => {
    const exps = (await q.query<{ experiment_id: string; model_type: string }>(
      "select experiment_id, model_type from learning.experiments where tenant_id = $1 and (sent_to_sales_at is not null or exists (select 1 from learning.signals s where s.tenant_id = $1 and s.experiment_id = learning.experiments.experiment_id)) order by coalesce(sent_to_sales_at, completed_at) desc nulls last limit 100", [t])).rows;
    // Every experiment's counts and accuracy in three queries, not six per experiment.
    const ids = exps.map((e) => e.experiment_id);
    const stats = await statsSummaryMany(q, t, ids);
    const accs = new Map((await q.query<{ experiment_id: string; a: string | null }>("select experiment_id, round(avg(score))::text a from learning.accuracy where tenant_id = $1 and experiment_id = any($2::uuid[]) and segment = '' and score is not null group by experiment_id", [t, ids])).rows.map((r) => [r.experiment_id, r.a]));
    const out: FunnelRow[] = [];
    for (const e of exps) {
      const s = stats.get(e.experiment_id)!;
      const acc = accs.get(e.experiment_id) ?? null;
      out.push({ experimentId: e.experiment_id, modelType: e.model_type, leads: s.leads, contacted: s.contacted, meetings: s.meetings, dealsWon: s.dealsWon, revenueCents: s.revenueCents,
        contactRate: rate(s.contacted, s.leads), positiveReplyRate: rate(s.positive, s.contacted), winRate: rate(s.dealsWon, s.contacted), accuracy: acc === null ? null : Number(acc) });
    }
    return out;
  });
}

/** What the business learned about why leads said no (hidden until enough leads are tagged). */
export type Insight = {
  hidden: boolean; leadsTagged: number; headline: string | null;
  outcomes: { tag: string; label: string; share: number; count: number }[];
  topObjections: { category: Category; label: string; share: number; phrases: string[] }[];
};
/** "73% said too expensive": what sales heard, summarised. Hidden below MIN_GROUP tagged leads so it can't point at one customer. */
export function insight(actor: Actor, experimentId: string): Promise<Result<Insight>> {
  return tx(actor, "marketing.insight", async (q, t) => {
    await mustExist(q, experimentId);
    const s = await statsFor(q, t, experimentId);
    if (s.tagged < MIN_GROUP) return { hidden: true, leadsTagged: s.tagged, headline: null, outcomes: [], topObjections: [] };
    const outcomes = s.outcomes.map((o) => ({ tag: o.tag, label: OUTCOME_LABEL[o.tag] ?? o.tag, count: o.count, share: rate(o.count, s.tagged) }));
    const top = outcomes.find((o) => o.tag !== "interested");
    return {
      hidden: false, leadsTagged: s.tagged, outcomes,
      headline: top ? `${Math.round(top.share * 100)}% said ${top.label.toLowerCase()}` : null,
      topObjections: s.objectionLeads >= MIN_GROUP ? s.objections.slice(0, 5).map((o) => ({ category: o.category, label: CATEGORY_LABEL[o.category], share: rate(o.count, s.objectionLeads), phrases: o.phrases })) : [],
    };
  });
}

// ---------- The Learning screens (interface agreed with the Learning area) ----------

/** One row of "prediction vs reality". */
export type PvrRow = { dimension: Dimension; predicted: string | null; actual: string | null; label: Label; score: number | null; basedOn: { source: string; count: number }[] };
/** Prediction vs reality for an experiment (marketing.insight). */
export function predictionVsReality(actor: Actor, experimentId: string): Promise<Result<PvrRow[]>> {
  return tx(actor, "marketing.insight", async (q, t) => {
    await mustExist(q, experimentId);
    return (await verdictsFor(q, t, experimentId)).filter((v) => !v.segment)
      .map((v) => ({ dimension: v.dimension, predicted: v.predicted, actual: v.actual, label: v.label, score: v.score, basedOn: v.basedOn }));
  });
}

/** One model's track record in this business. */
export type TrackRecordRow = { modelType: string; matched: number; partial: number; total: number; averageScore: number | null; summary: string; series: { month: string; matched: number; total: number }[] };
/** Per model, this business's predictions that met reality. Shown on the results page as "Track record". */
export function trackRecord(actor: Actor): Promise<Result<TrackRecordRow[]>> {
  return tx(actor, "marketing.insight", async (q, t) => {
    const rows = (await q.query<{ model_type: string; month: string; matched: number; partial: number; total: number; score: string }>(`
      select model_type, to_char(date_trunc('month', scored_at), 'YYYY-MM') as month, count(*) filter (where label = 'match')::int matched,
        count(*) filter (where label = 'partial')::int partial, count(*)::int total, sum(score)::text score
      from learning.accuracy where tenant_id = $1 and segment = '' and label in ('match','partial','miss') group by 1, 2 order by 1, 2`, [t])).rows;
    const by = new Map<string, TrackRecordRow & { scoreSum: number }>();
    for (const r of rows) {
      const x = by.get(r.model_type) ?? { modelType: r.model_type, matched: 0, partial: 0, total: 0, averageScore: null, summary: "", series: [], scoreSum: 0 };
      x.matched += r.matched; x.partial += r.partial; x.total += r.total; x.scoreSum += Number(r.score);
      x.series.push({ month: r.month, matched: r.matched, total: r.total });
      by.set(r.model_type, x);
    }
    return [...by.values()].map(({ scoreSum, ...x }) => {
      const avg = x.total ? Math.round(scoreSum / x.total) : null;
      const exps = x.series.reduce((n, s) => n + s.total, 0);
      return { ...x, averageScore: avg, summary: `${avg}% accurate across ${exps} prediction${exps === 1 ? "" : "s"} checked against real results` };
    });
  });
}

/**
 * Ad by ad, predicted vs real (marketing.insight): each ad the Ad test judged, whether it was a picture, video or sound
 * file, its predicted rank and scores next to real impressions, clicks and click rate. Aggregates only. Empty rows for
 * any experiment that isn't an Ad test.
 */
export function creativeOutcomes(actor: Actor, experimentId: string): Promise<Result<CreativeTable>> {
  return tx(actor, "marketing.insight", async (q, t) => {
    await mustExist(q, experimentId);
    const creatives = await adCreatives(q, experimentId);
    if (!creatives.length) return { rows: [], summary: { counted: 0, winner: null, testPicked: null, expertPicked: null } };
    return creativeTable(creatives, (await adStats(q, t, experimentId)).ads);
  });
}

/** Where one experiment is in the loop: test, buyers, outreach, results, learned. */
export type LoopRow = { experimentId: string; modelType: string; stages: Record<"test" | "buyers" | "outreach" | "results" | "learned", "has_data" | "waiting" | "not_used">; lastSignalAt: Date | null };
/** The loop map for one experiment or all of them (marketing.insight). */
export function loopFor(actor: Actor, experimentId?: string): Promise<Result<LoopRow[]>> {
  return tx(actor, "marketing.insight", async (q, t) => {
    if (experimentId && !isId(experimentId)) throw new Refusal(NOT_FOUND);
    const exps = (await q.query<{ experiment_id: string; model_type: string; completed_at: Date | null; sent_to_sales_at: Date | null; list_id: string | null }>(
      "select experiment_id, model_type, completed_at, sent_to_sales_at, list_id from learning.experiments where tenant_id = $1 and ($2::uuid is null or experiment_id = $2) order by completed_at desc nulls last limit 100",
      [t, experimentId ?? null])).rows;
    // Every experiment's counts, ads and "learned" flag in five queries, not about ten per experiment.
    const ids = exps.map((e) => e.experiment_id);
    const stats = await statsSummaryMany(q, t, ids);
    const campaigns = new Set((await q.query<{ experiment_id: string }>("select distinct experiment_id from learning.ad_campaigns where tenant_id = $1 and experiment_id = any($2::uuid[])", [t, ids])).rows.map((r) => r.experiment_id));
    const withResults = new Set((await q.query<{ experiment_id: string }>(`select distinct r.experiment_id from learning.ad_results r join learning.ad_campaigns c on c.tenant_id = r.tenant_id and c.campaign_id = r.campaign_id
      where r.tenant_id = $1 and r.experiment_id = any($2::uuid[])`, [t, ids])).rows.map((r) => r.experiment_id));
    const learnedIds = new Set((await q.query<{ experiment_id: string }>(`select experiment_id from learning.accuracy where tenant_id = $1 and experiment_id = any($2::uuid[]) and label in ('match','partial','miss')
      union select experiment_id from learning.changes where tenant_id = $1 and experiment_id = any($2::uuid[])`, [t, ids])).rows.map((r) => r.experiment_id));
    const out: LoopRow[] = [];
    for (const e of exps) {
      const s = stats.get(e.experiment_id)!;
      const ads = { campaigns: campaigns.has(e.experiment_id) ? 1 : 0, ads: withResults.has(e.experiment_id) ? [1] : [] };
      const learned = learnedIds.has(e.experiment_id);
      const outreach = s.contacted > 0;
      out.push({ experimentId: e.experiment_id, modelType: e.model_type, lastSignalAt: s.lastSignalAt, stages: {
        test: e.completed_at ? "has_data" : "waiting",
        buyers: e.list_id ? "has_data" : e.sent_to_sales_at ? "waiting" : ads.campaigns ? "not_used" : "waiting",
        outreach: outreach ? "has_data" : e.sent_to_sales_at ? "waiting" : ads.campaigns ? "not_used" : "waiting",
        results: s.tagged || s.meetings || s.dealsWon || ads.ads.length ? "has_data" : "waiting",
        learned: learned ? "has_data" : "waiting",
      } });
    }
    return out;
  });
}

/** Something the research models changed because of real results. */
export type Change = { id: string; at: Date; text: string; personaSet: string | null; basedOn: { source: string; count: number }[]; experimentId: string | null; dimension: Dimension | null };
/** What changed because of real results, newest first (marketing.insight). */
export function learnedChanges(actor: Actor, opts: { experimentId?: string }): Promise<Result<Change[]>> {
  return tx(actor, "marketing.insight", async (q, t) => {
    if (opts.experimentId && !isId(opts.experimentId)) return [];
    let model: string | null = null;
    if (opts.experimentId) model = (await q.query<{ m: string }>("select model_type m from learning.experiments where tenant_id = $1 and experiment_id = $2", [t, opts.experimentId])).rows[0]?.m ?? null;
    if (opts.experimentId && !model) return [];
    // An experiment's changes: its own verdicts, plus the persona updates for its model (grounding is per model and segment).
    return (await q.query<{ id: string; at: Date; text: string; persona_set: string | null; based_on: Change["basedOn"]; experiment_id: string | null; dimension: Dimension | null }>(`
      select id::text, at, text, persona_set, based_on, experiment_id, dimension from learning.changes
      where tenant_id = $1 and ($2::uuid is null or experiment_id = $2 or (experiment_id is null and model_type = $3)) order by at desc, id desc limit 100`,
      [t, opts.experimentId ?? null, model])).rows
      .map((r) => ({ id: r.id, at: r.at, text: r.text, personaSet: r.persona_set, basedOn: r.based_on, experimentId: r.experiment_id, dimension: r.dimension }));
  });
}

/** Where learning signals came from and when they last arrived. */
export type SignalSource = { source: "calls" | "emails" | "replies" | "deals" | "ad_results" | "manual"; count: number; lastSyncedAt: Date | null };
/** Signal counts by source (marketing.insight). */
export function signalSources(actor: Actor): Promise<Result<SignalSource[]>> {
  return tx(actor, "marketing.insight", async (q, t) => {
    const r = (await q.query<{ kind: string; n: number; last: Date | null }>("select kind, count(*)::int n, max(at) last from learning.signals where tenant_id = $1 group by kind", [t])).rows;
    const pick = (...k: string[]) => ({ count: r.filter((x) => k.includes(x.kind)).reduce((n, x) => n + x.n, 0),
      lastSyncedAt: r.filter((x) => k.includes(x.kind) && x.last).map((x) => x.last!).sort((a, b) => +b - +a)[0] ?? null });
    const ads = (await q.query<{ n: number; last: Date | null }>("select count(*)::int n, max(period_end) last from learning.ad_results where tenant_id = $1", [t])).rows[0];
    const manual = await manualTotals(q, t);
    return [
      { source: "calls", ...pick("call_connected") }, { source: "emails", ...pick("email_sent") }, { source: "replies", ...pick("email_replied") },
      { source: "deals", ...pick("deal_won", "deal_lost") }, { source: "ad_results", count: ads.n, lastSyncedAt: ads.last }, { source: "manual", count: manual.count, lastSyncedAt: manual.last },
    ];
  });
}

// ---------- Owner ----------

/** Credits counted as research spend: research runs and the contact reveals that sales makes from research lists. */
const SPEND_OPS = ["research", "research_tokens", "lookup", "phone_lookup"];
/** The owner's learning summary: experiments, revenue influenced, credits spent and accuracy over time. */
export type OwnerSummary = {
  experimentsRun: number; revenueInfluencedCents: number; creditsSpent: number; creditsSpentCents: number; returnMultiple: number | null;
  accuracyByMonth: { month: string; matched: number; total: number }[];
  /** Real ad spend and conversions the business reported for ads made from its research (ads module, ad.results_reported). */
  adSpendCents: number; adConversions: number;
  /** Revenue influenced per dollar of research and ad spend together, or null before any spend. */
  totalReturnMultiple: number | null;
};
/**
 * Revenue influenced by research (won value on leads from research lists), credits spent since the first experiment, and
 * the return (revenue ÷ the money value of those credits). Credits are counted from the billing ledger by operation, so
 * reveals made on non-research leads in the same period are included: the return is a floor, not a ceiling.
 */
export function ownerSummary(actor: Actor): Promise<Result<OwnerSummary>> {
  return tx(actor, "research.owner_summary", async (q, t) => {
    const e = (await q.query<{ n: number; first: Date | null }>("select count(*) filter (where completed_at is not null)::int n, min(completed_at) first from learning.experiments where tenant_id = $1", [t])).rows[0];
    const revenue = Number((await q.query<{ r: string }>(`select coalesce(sum(value_cents), 0)::text r from (select distinct on (lead_id) value_cents from learning.signals
      where tenant_id = $1 and kind = 'deal_won' order by lead_id, at desc) w`, [t])).rows[0].r);
    const usage = e.first ? await usageByOp(q, t, e.first, new Date()) : [];
    const credits = usage.filter((u) => SPEND_OPS.includes(u.op)).reduce((n, u) => n + u.credits, 0);
    const unitCents = Math.round((await priceBook(q)).unit * 100);
    const spendCents = credits * unitCents;
    const months = (await q.query<{ month: string; matched: number; total: number }>(`select to_char(date_trunc('month', scored_at), 'YYYY-MM') as month,
      count(*) filter (where label = 'match')::int matched, count(*)::int total from learning.accuracy where tenant_id = $1 and segment = '' and label in ('match','partial','miss') group by 1 order by 1`, [t])).rows;
    const ads = (await q.query<{ spend: string; conv: string }>("select coalesce(sum(spend_cents), 0)::text spend, coalesce(sum(conversions), 0)::text conv from learning.ad_results where tenant_id = $1", [t])).rows[0];
    const adSpendCents = Number(ads.spend), allSpend = spendCents + adSpendCents;
    return { experimentsRun: e.n, revenueInfluencedCents: revenue, creditsSpent: credits, creditsSpentCents: spendCents,
      returnMultiple: spendCents ? Math.round((revenue / spendCents) * 10) / 10 : null, accuracyByMonth: months,
      adSpendCents, adConversions: Number(ads.conv), totalReturnMultiple: allSpend ? Math.round((revenue / allSpend) * 10) / 10 : null };
  });
}

// ---------- The AI layer's feedback loop ----------

/** How long the owner's AI feedback looks back. Long enough to see a trend, short enough that old wording drops out. */
export const AI_FEEDBACK_DAYS = 90;
/** People's decisions on one kind of AI work: how often it went as written, was edited first, or was thrown away. */
export type AiFeedbackRow = { source: AiDecision["source"]; purpose: string; approved: number; edited: number; rejected: number; acceptRate: number };
/**
 * Which AI work people trust, per product and purpose, over the last AI_FEEDBACK_DAYS days (docs/ai-layer-map.md R6).
 * acceptRate counts edited approvals as accepted: the work was used. Owner only; counts only, never a lead or wording.
 */
export function aiFeedback(actor: Actor): Promise<Result<AiFeedbackRow[]>> {
  // audit.read_own: owner only and tied to no product, because this covers sales, marketing and agents, not just research.
  return tx(actor, "audit.read_own", async (q, t) => (await q.query<{ source: AiDecision["source"]; purpose: string; approved: number; edited: number; rejected: number }>(`
    select source, purpose, count(*) filter (where decision = 'approved')::int approved, count(*) filter (where decision = 'edited')::int edited,
      count(*) filter (where decision = 'rejected')::int rejected
    from learning.ai_decisions where tenant_id = $1 and at > now() - make_interval(days => $2)
    group by source, purpose order by source, purpose`, [t, AI_FEEDBACK_DAYS])).rows
    .map((r) => ({ ...r, acceptRate: rate(r.approved + r.edited, r.approved + r.edited + r.rejected) })));
}

// ---------- Super admin ----------

/** Accuracy cells across businesses are hidden below this many businesses, so no one business can be singled out. */
export const MIN_BUSINESSES = 3;
/** Accuracy of one engine version across businesses (scores only). */
export type EngineAccuracy = { engine: string; version: string; modelType: string; tenants: number; predictions: number; matchRate: number | null; byMonth: { month: string; matchRate: number | null }[] };
/** Accuracy per engine and pinned version, across businesses. Scores only. Cells with fewer than 3 businesses are hidden. */
export async function engineAccuracy(actor: Actor): Promise<EngineAccuracy[]> {
  assertCan(actor, "platform.console");
  return withPlatform({ userId: actor.userId }, async (q) => {
    const rows = (await q.query<{ tenant_id: string; experiment_id: string; model_type: string; label: Label; month: string }>(`
      select tenant_id, experiment_id, model_type, label, to_char(date_trunc('month', scored_at), 'YYYY-MM') as month
      from learning.accuracy where segment = '' and label in ('match','partial','miss')`)).rows;
    const engines = await enginesForConsole(q, [...new Set(rows.map((r) => r.experiment_id))]);
    const cells = new Map<string, { engine: string; version: string; modelType: string; tenants: Set<string>; n: number; m: number; months: Map<string, { n: number; m: number; t: Set<string> }> }>();
    for (const r of rows) {
      const en = engines.get(r.experiment_id) ?? { engine: "unknown", version: "unknown" };
      const k = `${en.engine}|${en.version}|${r.model_type}`;
      const c = cells.get(k) ?? { engine: en.engine, version: en.version, modelType: r.model_type, tenants: new Set(), n: 0, m: 0, months: new Map() };
      c.tenants.add(r.tenant_id); c.n++; if (r.label === "match") c.m++;
      const mo = c.months.get(r.month) ?? { n: 0, m: 0, t: new Set<string>() };
      mo.n++; if (r.label === "match") mo.m++; mo.t.add(r.tenant_id);
      c.months.set(r.month, mo);
      cells.set(k, c);
    }
    return [...cells.values()].map((c) => {
      const shown = c.tenants.size >= MIN_BUSINESSES;
      return { engine: c.engine, version: c.version, modelType: c.modelType, tenants: c.tenants.size, predictions: shown ? c.n : 0, matchRate: shown ? c.m / c.n : null,
        byMonth: shown ? [...c.months].sort().map(([month, v]) => ({ month, matchRate: v.t.size >= MIN_BUSINESSES ? v.m / v.n : null })) : [] };
    });
  });
}

// ---------- Event consumers ----------

/** Consumer name for the learning loop. */
export const CONSUMER = "learning.loop";
const TYPES: EventType[] = ["research.experiment_completed", "research.buyer_profile.approved", "prospect_list.drafted", "prospect_list.approved", "sales.lead_signal",
  "sales.objection_heard", "ad.draft_created", "ad.results_reported", "research.personas_refreshed",
  // The AI layer's feedback loop (docs/ai-layer-map.md R6): every decision a person makes on AI work, from every product.
  "ai.draft_approved", "ai.draft_rejected", "marketing.approval_decided", "approval.decided"];

/** Marketing approvals that are AI work. Budget approvals (extra paid round, over-budget run) are a person's spending call, not AI output. */
const AI_APPROVAL_KINDS = new Set(["ad_copy", "buyer_profile", "campaign_draft"]);
type AiDecision = { source: "assistant" | "autopilot" | "marketing" | "agents"; purpose: string; decision: "approved" | "edited" | "rejected" };

/** Turns one decision event into the row learning keeps, or null when it isn't a decision on AI work. */
function aiDecisionOf(e: DeliveredEvent): AiDecision | null {
  switch (e.type) {
    case "ai.draft_approved": {
      const p = (e as DeliveredEvent<"ai.draft_approved">).payload;
      return { source: p.via ?? "assistant", purpose: p.kind, decision: p.edited ? "edited" : "approved" };
    }
    case "ai.draft_rejected": {
      const p = (e as DeliveredEvent<"ai.draft_rejected">).payload;
      return { source: p.via ?? "assistant", purpose: p.kind, decision: "rejected" };
    }
    case "marketing.approval_decided": {
      const p = (e as DeliveredEvent<"marketing.approval_decided">).payload;
      if (!AI_APPROVAL_KINDS.has(p.kind)) return null;
      return { source: "marketing", purpose: p.kind, decision: p.decision === "edited_approved" ? "edited" : p.decision };
    }
    case "approval.decided": {
      const p = (e as DeliveredEvent<"approval.decided">).payload;
      // "resolved" means a specialist handled the exception themselves: nobody judged the agent's work.
      if (p.decision === "resolved") return null;
      return { source: "agents", purpose: "handoff", decision: p.decision === "edited_approved" ? "edited" : p.decision === "declined" ? "rejected" : "approved" };
    }
    default: return null;
  }
}

async function ensureExperiment(q: Queryable, t: string, experimentId: string, modelType?: string): Promise<string> {
  const m = modelType ?? (await predictionFor(q, experimentId))?.modelType ?? "unknown";
  await q.query("insert into learning.experiments(tenant_id, experiment_id, model_type) values ($1,$2,$3) on conflict do nothing", [t, experimentId, m]);
  return (await q.query<{ m: string }>("select model_type m from learning.experiments where tenant_id = $1 and experiment_id = $2", [t, experimentId])).rows[0].m;
}

async function handle(q: Queryable, e: DeliveredEvent): Promise<void> {
  const t = e.tenantId!;
  const ai = aiDecisionOf(e);
  if (ai) {
    // Purpose is a code like follow_up; anything else is dropped rather than stored (the table check would refuse it too).
    if (!/^[a-z_]{1,40}$/.test(ai.purpose)) return;
    await q.query(`insert into learning.ai_decisions(tenant_id, event_id, source, purpose, decision, at) values ($1,$2,$3,$4,$5,$6)
      on conflict (tenant_id, event_id) do nothing`, [t, e.id, ai.source, ai.purpose, ai.decision, e.occurredAt]);
    return;
  }
  switch (e.type) {
    case "research.experiment_completed": {
      const p = (e as DeliveredEvent<"research.experiment_completed">).payload;
      await ensureExperiment(q, t, p.experimentId, p.modelType);
      await q.query("update learning.experiments set completed_at = coalesce(completed_at, $3) where tenant_id = $1 and experiment_id = $2", [t, p.experimentId, e.occurredAt]);
      return;
    }
    case "research.buyer_profile.approved": {
      const p = (e as DeliveredEvent<"research.buyer_profile.approved">).payload;
      await ensureExperiment(q, t, p.experimentId, p.modelType);
      await q.query("update learning.experiments set sent_to_sales_at = coalesce(sent_to_sales_at, $3) where tenant_id = $1 and experiment_id = $2", [t, p.experimentId, e.occurredAt]);
      return;
    }
    case "prospect_list.drafted": case "prospect_list.approved": {
      const p = e.payload as { listId: string; experimentId: string };
      await ensureExperiment(q, t, p.experimentId);
      await q.query(`update learning.experiments set list_id = $3, list_approved_at = case when $4 then coalesce(list_approved_at, $5) else list_approved_at end
        where tenant_id = $1 and experiment_id = $2`, [t, p.experimentId, p.listId, e.type === "prospect_list.approved", e.occurredAt]);
      return;
    }
    case "sales.lead_signal": {
      const p = (e as DeliveredEvent<"sales.lead_signal">).payload;
      await ensureExperiment(q, t, p.experimentId);
      const r = await q.query(`insert into learning.signals(tenant_id, event_id, experiment_id, lead_id, kind, outcome, stage, value_cents, segment, at)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict (tenant_id, event_id) do nothing`,
        [t, e.id, p.experimentId, p.leadId, p.kind, p.outcome, p.stage, p.valueCents, p.segment.slice(0, 160), p.at]);
      if (r.rowCount && p.kind !== "lead_added" && p.kind !== "email_sent") await recalibrate(q, t, p.experimentId);
      return;
    }
    case "sales.objection_heard": {
      const p = (e as DeliveredEvent<"sales.objection_heard">).payload;
      const model = await ensureExperiment(q, t, p.experimentId);
      const words = categorise(p.phrase);
      const category: Category = words !== "other" ? words : categoryOfOutcome(p.outcome) ?? "other";
      const r = await q.query(`insert into learning.phrases(tenant_id, event_id, experiment_id, lead_id, outcome, category, phrase, segment, at)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (tenant_id, event_id) do nothing`, [t, e.id, p.experimentId, p.leadId, p.outcome, category, p.phrase.slice(0, 200), p.segment.slice(0, 160), p.at]);
      if (!r.rowCount) return;
      await recalibrate(q, t, p.experimentId);
      if (model !== "unknown") await maybeGround(q, t, model, p.segment.slice(0, 160));
      return;
    }
    case "ad.draft_created": {
      const p = (e as DeliveredEvent<"ad.draft_created">).payload;
      await ensureExperiment(q, t, p.experimentId);
      await q.query("insert into learning.ad_campaigns(tenant_id, campaign_id, experiment_id, option_label) values ($1,$2,$3,$4) on conflict do nothing", [t, p.draftId, p.experimentId, p.optionLabel.slice(0, 300)]);
      return;
    }
    case "ad.results_reported": {
      const p = (e as DeliveredEvent<"ad.results_reported">).payload;
      await ensureExperiment(q, t, p.experimentId);
      const r = await q.query(`insert into learning.ad_results(tenant_id, event_id, campaign_id, experiment_id, impressions, clicks, conversions, spend_cents, period_end)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (tenant_id, event_id) do nothing`,
        [t, e.id, p.campaignId, p.experimentId, Math.max(0, Math.floor(p.impressions)), Math.max(0, Math.floor(p.clicks)), Math.max(0, Math.floor(p.conversions)), Math.max(0, Math.floor(p.spendCents)), p.periodEnd]);
      if (r.rowCount) await recalibrate(q, t, p.experimentId);
      return;
    }
    case "research.personas_refreshed": {
      const p = (e as DeliveredEvent<"research.personas_refreshed">).payload;
      await q.query(`update learning.changes set persona_set = $3 where tenant_id = $1 and segment = $2 and persona_set is null and dimension is null`,
        [t, p.segment.slice(0, 160), `v${p.groundingVersion} · ${p.personaIds.length} personas`.slice(0, 120)]);
      return;
    }
  }
}

registerConsumer({ name: CONSUMER, types: TYPES, handle });

export { MIN_GROUP, SCORE_CONTACTED, SCORE_IMPRESSIONS } from "./aggregate";
export { CATEGORIES, CATEGORY_LABEL, type Category } from "./categories";
/** Calibration dimension and label types, re-exported for screens. */
export type { Dimension, Label } from "./calibrate";
