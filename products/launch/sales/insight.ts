/**
 * Outcome tags counted for one business over a period, and nothing else: no lead, contact, salesperson, note, call,
 * email, text or recording. The database function only answers owners and the Marketing department, inside their
 * own business. Other modules (marketing, learning) read sales outcomes only through this.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { OUTCOMES, type Outcome } from "./repo";

/** Outcome tag counts for one business over a period, and nothing else. */
export async function outcomeSummary(q: Queryable, from: Date, to: Date): Promise<Record<Outcome, number>> {
  const r = await q.query<{ outcome: Outcome; n: number }>("select outcome, n from sales.outcome_summary($1, $2)", [from, to]);
  const out = Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<Outcome, number>;
  for (const x of r.rows) if (x.outcome in out) out[x.outcome] = x.n;
  return out;
}
