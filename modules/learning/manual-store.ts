/** Reads of learning.manual_signals, shared by the manual-signal command, calibration and the Learning page. */
import "server-only";
import type { Queryable } from "@/shared/db/client";

/** Research models whose results are logged by hand (no integration reports them). */
export const MANUAL_MODELS = ["reaction", "market"] as const;
/** What a person can record by hand after launch. */
export const MANUAL_DIMENSIONS = ["price_accepted", "best_market"] as const;
/** A dimension that can be recorded by hand. */
export type ManualDimension = (typeof MANUAL_DIMENSIONS)[number];
/** How each manual dimension is shown. */
export const MANUAL_DIMENSION_LABEL: Record<ManualDimension, string> = { price_accepted: "Price accepted", best_market: "Best market" };
/** One manual post-launch observation. */
export type ManualEntry = { id: string; dimension: ManualDimension; actual: string; observation: string; metric: string | null; value: number | null; observedAt: string; createdAt: Date };

/** Entries for one experiment, newest first. Caller's business transaction (RLS decides). */
export async function manualEntries(q: Queryable, tenantId: string, experimentId: string): Promise<ManualEntry[]> {
  return (await q.query<{ id: string; dimension: ManualDimension; actual: string; observation: string; metric: string | null; value: string | null; observed_at: string; created_at: Date }>(
    `select id, dimension, actual, observation, metric, value::text, to_char(observed_at, 'YYYY-MM-DD') observed_at, created_at from learning.manual_signals
     where tenant_id = $1 and experiment_id = $2 order by observed_at desc, created_at desc limit 50`, [tenantId, experimentId])).rows
    .map((r) => ({ id: r.id, dimension: r.dimension, actual: r.actual, observation: r.observation, metric: r.metric, value: r.value === null ? null : Number(r.value), observedAt: r.observed_at, createdAt: r.created_at }));
}

/** The latest entry and the count per dimension, for calibration. */
export async function latestManual(q: Queryable, tenantId: string, experimentId: string): Promise<Map<ManualDimension, { actual: string; count: number }>> {
  const rows = (await q.query<{ dimension: ManualDimension; actual: string; n: number }>(`
    select distinct on (dimension) dimension, actual, count(*) over (partition by dimension)::int n from learning.manual_signals
    where tenant_id = $1 and experiment_id = $2 order by dimension, observed_at desc, created_at desc`, [tenantId, experimentId])).rows;
  return new Map(rows.map((r) => [r.dimension, { actual: r.actual, count: r.n }]));
}

/** Count and last entry time across the business, for "Data feeding the loop". */
export async function manualTotals(q: Queryable, tenantId: string): Promise<{ count: number; last: Date | null }> {
  const r = (await q.query<{ n: number; last: Date | null }>("select count(*)::int n, max(created_at) last from learning.manual_signals where tenant_id = $1", [tenantId])).rows[0];
  return { count: r.n, last: r.last };
}
