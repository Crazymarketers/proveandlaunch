/**
 * Route planning: which trunks a call to one destination tries, in what order.
 *
 * Pure so it can be tested without a network and reused by the console (route tester, margin check) and, in step 2,
 * by the edge that answers Kamailio's routing lookups.
 */

/** A trunk that can reach the destination, with its cost already converted to US micro-dollars a minute. */
export interface Candidate {
  trunkId: string;
  name: string;
  status: string;
  /** Null when the trunk's currency has no exchange rate yet: such a trunk is never used. */
  costUsdMicros: number | null;
  /** Share of recent calls answered (0–1), null when there are too few calls to tell. */
  answerRate: number | null;
}

/** A per-prefix rule the super admin set; without one the route is plain least cost. */
export interface RouteRule {
  strategy: "least_cost" | "best_quality" | "fixed";
  trunkOrder: readonly string[];
  excluded: readonly string[];
}

/** At most this many trunks are tried per call: more adds post-dial delay the caller hears as silence. */
export const MAX_TRIES = 3;

const byCost = (a: Candidate, b: Candidate) => (a.costUsdMicros as number) - (b.costUsdMicros as number);

/** Orders the usable trunks for one destination and keeps the first {@link MAX_TRIES}. */
export function planRoute(candidates: readonly Candidate[], rule: RouteRule | null): Candidate[] {
  const excluded = new Set(rule?.excluded ?? []);
  const usable = candidates.filter((c) => c.status === "live" && c.costUsdMicros != null && !excluded.has(c.trunkId));
  let ordered: Candidate[];
  if (rule?.strategy === "fixed") {
    const pos = new Map(rule.trunkOrder.map((id, i) => [id, i]));
    const pinned = usable.filter((c) => pos.has(c.trunkId)).sort((a, b) => pos.get(a.trunkId)! - pos.get(b.trunkId)!);
    ordered = [...pinned, ...usable.filter((c) => !pos.has(c.trunkId)).sort(byCost)];
  } else if (rule?.strategy === "best_quality") {
    ordered = [...usable].sort((a, b) => {
      if (a.answerRate == null && b.answerRate == null) return byCost(a, b);
      if (a.answerRate == null) return 1;
      if (b.answerRate == null) return -1;
      return b.answerRate - a.answerRate || byCost(a, b);
    });
  } else {
    ordered = [...usable].sort(byCost);
  }
  return ordered.slice(0, MAX_TRIES);
}

/**
 * Checks a sell price against a route plan. A call can fail over to any trunk in the plan, so the price must beat
 * the dearest of them, not just the cheapest; otherwise a fail-over turns a sale into a loss.
 */
export function marginCheck(sellUsdMicros: number, plan: readonly Candidate[]): { ok: boolean; worstCostUsdMicros: number | null; marginPct: number | null } {
  if (plan.length === 0) return { ok: false, worstCostUsdMicros: null, marginPct: null };
  const worst = Math.max(...plan.map((p) => p.costUsdMicros as number));
  const marginPct = sellUsdMicros > 0 ? Math.floor(((sellUsdMicros - worst) * 100) / sellUsdMicros) : null;
  return { ok: sellUsdMicros > worst, worstCostUsdMicros: worst, marginPct };
}
