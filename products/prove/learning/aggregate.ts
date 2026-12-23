/**
 * Per-experiment numbers from learning's own tables (signals, phrases, ad results). Pure reads, inside the caller's
 * business transaction. Nothing here names a lead, a rep or an activity: callers get counts, shares and phrases.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { categorise, categoryOfOutcome, CATEGORY_LABEL, type Category } from "./categories";

/** Smallest number of leads an aggregate may rest on before it is shown, so no figure points at one person. */
export const MIN_GROUP = 5;            // an aggregate (an "actual", an insight) shows only once it rests on this many leads
/** A lead-based prediction is scored once this many leads were contacted. */
export const SCORE_CONTACTED = 20;     // a lead-based prediction is scored once this many leads were contacted
/** An ad counts once it has had this many impressions. */
export const SCORE_IMPRESSIONS = 1000; // an ad counts once it had this many impressions

const CONTACT_KINDS = ["call_made", "call_connected", "email_sent", "email_replied", "meeting_booked", "meeting_held", "outcome_tagged"];

/**
 * Each lead's latest outcome tag, to join as `t`, and what makes a lead positive: that tag says so, or they replied and
 * nobody has tagged them yet. Counting every reply made "not interested" replies look like good news.
 */
const LATEST_TAG = `tag as (select distinct on (experiment_id, lead_id) experiment_id, lead_id, outcome from learning.signals
        where tenant_id = $1 and experiment_id = any($2::uuid[]) and kind = 'outcome_tagged' and outcome is not null order by experiment_id, lead_id, at desc, id desc)`;
const POSITIVE = "count(distinct s.lead_id) filter (where t.outcome = 'interested' or (t.outcome is null and s.kind = 'email_replied'))::int positive";

/** What happened to the leads from one experiment: contacts, replies, meetings, deals, revenue and outcome tags. */
export type Stats = {
  leads: number; contacted: number; positive: number; meetings: number; dealsWon: number; revenueCents: number;
  tagged: number; outcomes: { tag: string; count: number }[];
  objections: { category: Category; count: number; phrases: string[] }[]; objectionLeads: number; phraseCount: number;
  segments: { segment: string; contacted: number; meetings: number; positive: number }[];
  lastSignalAt: Date | null;
};

/** segment '' = every segment; otherwise only leads in that segment ("Dental clinics · 11–50"). */
export async function statsFor(q: Queryable, tenantId: string, experimentId: string, segment = ""): Promise<Stats> {
  const s = (await q.query<{ leads: number; contacted: number; positive: number; meetings: number; won: number; revenue: string; last: Date | null }>(`
    with ${LATEST_TAG}, won as (select distinct on (lead_id) lead_id, value_cents from learning.signals where tenant_id = $1 and experiment_id = any($2::uuid[]) and ($4 = '' or segment = $4) and kind = 'deal_won' order by lead_id, at desc)
    select count(distinct s.lead_id)::int leads,
      count(distinct s.lead_id) filter (where s.kind = any($3))::int contacted,
      ${POSITIVE},
      count(distinct s.lead_id) filter (where s.kind in ('meeting_booked','meeting_held'))::int meetings,
      (select count(*) from won)::int won, (select coalesce(sum(value_cents), 0) from won)::text revenue, max(s.at) last
    from learning.signals s left join tag t on t.experiment_id = s.experiment_id and t.lead_id = s.lead_id
    where s.tenant_id = $1 and s.experiment_id = any($2::uuid[]) and ($4 = '' or s.segment = $4)`, [tenantId, [experimentId], CONTACT_KINDS, segment])).rows[0];
  // Each lead counts once, with its latest outcome tag and the latest thing the customer said.
  const tags = (await q.query<{ lead_id: string; outcome: string; segment: string }>(`
    select distinct on (lead_id) lead_id, outcome, segment from learning.signals
    where tenant_id = $1 and experiment_id = $2 and ($3 = '' or segment = $3) and kind = 'outcome_tagged' and outcome is not null order by lead_id, at desc, id desc`, [tenantId, experimentId, segment])).rows;
  const said = new Map((await q.query<{ lead_id: string; phrase: string; category: Category }>(`
    select distinct on (lead_id) lead_id, phrase, category from learning.phrases where tenant_id = $1 and experiment_id = $2 and ($3 = '' or segment = $3) order by lead_id, at desc, id desc`,
    [tenantId, experimentId, segment])).rows.map((r) => [r.lead_id, r]));
  const phraseCount = Number((await q.query<{ n: number }>("select count(*)::int n from learning.phrases where tenant_id = $1 and experiment_id = $2 and ($3 = '' or segment = $3)", [tenantId, experimentId, segment])).rows[0].n);
  const outcomes = new Map<string, number>();
  const cats = new Map<Category, { count: number; phrases: string[] }>();
  let objectionLeads = 0;
  for (const t of tags) {
    outcomes.set(t.outcome, (outcomes.get(t.outcome) ?? 0) + 1);
    if (t.outcome === "interested") continue;
    const p = said.get(t.lead_id);
    const fromWords = p ? p.category : null;
    const cat = fromWords && fromWords !== "other" ? fromWords : categoryOfOutcome(t.outcome) ?? "other";
    objectionLeads++;
    const c = cats.get(cat) ?? { count: 0, phrases: [] };
    c.count++;
    if (p && c.phrases.length < 3 && !c.phrases.includes(p.phrase)) c.phrases.push(p.phrase);
    cats.set(cat, c);
  }
  const segments = (await q.query<{ segment: string; contacted: number; meetings: number; positive: number }>(`
    with ${LATEST_TAG}
    select s.segment, count(distinct s.lead_id) filter (where s.kind = any($3))::int contacted,
      count(distinct s.lead_id) filter (where s.kind in ('meeting_booked','meeting_held'))::int meetings,
      ${POSITIVE}
    from learning.signals s left join tag t on t.experiment_id = s.experiment_id and t.lead_id = s.lead_id
    where s.tenant_id = $1 and s.experiment_id = any($2::uuid[]) and s.segment <> '' and ($4 = '' or s.segment = $4) group by s.segment`, [tenantId, [experimentId], CONTACT_KINDS, segment])).rows;
  return {
    leads: s.leads, contacted: s.contacted, positive: s.positive, meetings: s.meetings, dealsWon: s.won, revenueCents: Number(s.revenue),
    tagged: tags.length, outcomes: [...outcomes].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count),
    objections: [...cats].map(([category, v]) => ({ category, ...v })).sort((a, b) => b.count - a.count), objectionLeads, phraseCount,
    segments, lastSignalAt: s.last,
  };
}

/** The headline counts of statsFor, for many experiments at once. */
export type StatsSummary = Pick<Stats, "leads" | "contacted" | "positive" | "meetings" | "dealsWon" | "revenueCents" | "tagged" | "lastSignalAt">;
const NO_STATS: StatsSummary = { leads: 0, contacted: 0, positive: 0, meetings: 0, dealsWon: 0, revenueCents: 0, tagged: 0, lastSignalAt: null };

/**
 * statsFor's headline counts (no phrases, objections or segments) for many experiments in two queries, for the funnel and
 * the loop map, which used to run statsFor's five queries for each of up to 100 experiments one after another.
 * Same numbers as statsFor with segment ''.
 */
export async function statsSummaryMany(q: Queryable, tenantId: string, experimentIds: string[]): Promise<Map<string, StatsSummary>> {
  const out = new Map<string, StatsSummary>();
  if (!experimentIds.length) return out;
  const rows = (await q.query<{ experiment_id: string; leads: number; contacted: number; positive: number; meetings: number; won: number; revenue: string; last: Date | null }>(`
    with ${LATEST_TAG}, won as (select distinct on (experiment_id, lead_id) experiment_id, lead_id, value_cents from learning.signals
        where tenant_id = $1 and experiment_id = any($2::uuid[]) and kind = 'deal_won' order by experiment_id, lead_id, at desc),
      w as (select experiment_id, count(*)::int won, coalesce(sum(value_cents), 0)::text revenue from won group by experiment_id)
    select s.experiment_id, count(distinct s.lead_id)::int leads,
      count(distinct s.lead_id) filter (where s.kind = any($3))::int contacted,
      ${POSITIVE},
      count(distinct s.lead_id) filter (where s.kind in ('meeting_booked','meeting_held'))::int meetings,
      coalesce(max(w.won), 0)::int won, coalesce(max(w.revenue), '0') revenue, max(s.at) last
    from learning.signals s left join w on w.experiment_id = s.experiment_id
      left join tag t on t.experiment_id = s.experiment_id and t.lead_id = s.lead_id
    where s.tenant_id = $1 and s.experiment_id = any($2::uuid[]) group by s.experiment_id`, [tenantId, experimentIds, CONTACT_KINDS])).rows;
  const tagged = new Map((await q.query<{ experiment_id: string; n: number }>(`select experiment_id, count(distinct lead_id)::int n from learning.signals
    where tenant_id = $1 and experiment_id = any($2::uuid[]) and kind = 'outcome_tagged' and outcome is not null group by experiment_id`, [tenantId, experimentIds])).rows
    .map((r) => [r.experiment_id, r.n]));
  for (const id of experimentIds) out.set(id, { ...NO_STATS, tagged: tagged.get(id) ?? 0 });
  for (const r of rows) out.set(r.experiment_id, { leads: r.leads, contacted: r.contacted, positive: r.positive, meetings: r.meetings, dealsWon: r.won,
    revenueCents: Number(r.revenue), tagged: tagged.get(r.experiment_id) ?? 0, lastSignalAt: r.last });
  return out;
}

/** One ad option's results. */
export type AdStat = { optionLabel: string; impressions: number; clicks: number; conversions: number; ctr: number };
/** Campaigns and per-option ad results for an experiment. */
export async function adStats(q: Queryable, tenantId: string, experimentId: string): Promise<{ campaigns: number; ads: AdStat[] }> {
  const campaigns = Number((await q.query<{ n: number }>("select count(*)::int n from learning.ad_campaigns where tenant_id = $1 and experiment_id = $2", [tenantId, experimentId])).rows[0].n);
  const ads = (await q.query<{ option_label: string; impressions: string; clicks: string; conversions: string }>(`
    select c.option_label, sum(r.impressions)::text impressions, sum(r.clicks)::text clicks, sum(r.conversions)::text conversions
    from learning.ad_results r join learning.ad_campaigns c on c.tenant_id = r.tenant_id and c.campaign_id = r.campaign_id
    where r.tenant_id = $1 and r.experiment_id = $2 group by c.option_label`, [tenantId, experimentId])).rows
    .map((r) => ({ optionLabel: r.option_label, impressions: Number(r.impressions), clicks: Number(r.clicks), conversions: Number(r.conversions), ctr: Number(r.impressions) ? Number(r.clicks) / Number(r.impressions) : 0 }));
  return { campaigns, ads };
}

/** "Dental clinics 11–50 staff" ~ "Dental clinics · 11–50": a predicted segment matches a real one when they share a size band or a significant word. */
export function segmentMatches(predicted: string, actual: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[–—-]/g, "-").replace(/,/g, "");
  const p = norm(predicted), a = norm(actual);
  const band = a.match(/\d+-\d+/)?.[0];
  const words = a.split(/[^a-z]+/).filter((w) => w.length >= 4 && !["staff", "with", "from", "businesses"].includes(w));
  const bandOk = !band || p.includes(band);
  const wordOk = !words.length || words.some((w) => p.includes(w));
  return bandOk && wordOk;
}

export { categorise, CATEGORY_LABEL };
