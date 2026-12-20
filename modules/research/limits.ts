/**
 * Research limits per plan, set by the super admin on the console's Research engines page. Two sources, one screen:
 * experiments a month and ads per Ad test are this table (research.plan_limits); focus group size and discussion rounds
 * are the shared research layer's plan caps (admin research settings), which the layer enforces at approval and estimate.
 */
import type { Queryable } from "@/shared/db/client";
import { getTenant } from "@/modules/identity/directory";
import type { ModelType } from "./types";
import { engineKeyFor } from "./engine";
import { capFor, type ResearchSettings } from "@/modules/admin/research-settings";

/** What a plan allows in research per month and per test. */
export type PlanLimits = { maxExperimentsMonth: number; maxPersonas: number; maxRounds: number; maxAdsPerTest: number };
/** For a plan with no row. Generous enough not to get in the way until the super admin sets real ones. */
export const DEFAULT_LIMITS = { maxExperimentsMonth: 50, maxAdsPerTest: 6 };

type Row = { plan_key: string; max_experiments_month: number; max_ads_per_test: number };
type Own = typeof DEFAULT_LIMITS;
const toOwn = (r: Row): Own => ({ maxExperimentsMonth: r.max_experiments_month, maxAdsPerTest: r.max_ads_per_test });
const merge = (own: Own, s: ResearchSettings, planKey: string | null): PlanLimits => {
  const cap = capFor(s, planKey);
  return { ...own, maxPersonas: cap.maxPersonas, maxRounds: cap.maxRounds };
};

/** The research limits for a plan, with the platform's focus group caps. */
export async function limitsForPlan(q: Queryable, planKey: string | null, s: ResearchSettings): Promise<PlanLimits> {
  const r = planKey ? (await q.query<Row>("select plan_key, max_experiments_month, max_ads_per_test from research.plan_limits where plan_key = $1", [planKey])).rows[0] : undefined;
  return merge(r ? toOwn(r) : DEFAULT_LIMITS, s, planKey);
}

/** The limits for the business of the current transaction (row-level security decides which business). */
export async function planLimitsFor(q: Queryable, tenantId: string, s: ResearchSettings): Promise<PlanLimits> {
  return limitsForPlan(q, (await getTenant(q, tenantId))?.planKey ?? null, s);
}

/** Every plan's limits, and which plans have their own row here (platform context: the console). */
export async function allPlanLimits(q: Queryable, planKeys: string[], s: ResearchSettings): Promise<Map<string, PlanLimits & { isDefault: boolean }>> {
  const rows = new Map((await q.query<Row>("select plan_key, max_experiments_month, max_ads_per_test from research.plan_limits")).rows.map((r) => [r.plan_key, toOwn(r)]));
  return new Map(planKeys.map((k) => [k, { ...merge(rows.get(k) ?? DEFAULT_LIMITS, s, k), isDefault: !rows.has(k) && !s.planCaps[k] }]));
}

/** Start of the calendar month (UTC), for experiments per month. */
export const monthStart = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));

/** Experiments the business started this month. */
export async function experimentsThisMonth(q: Queryable, tenantId: string): Promise<number> {
  return (await q.query<{ n: number }>("select count(*)::int n from research.experiments where tenant_id = $1 and created_at >= $2", [tenantId, monthStart()])).rows[0].n;
}

/** Whether the engine that runs this model is turned on. An engine with no registry row counts as on. */
export async function modelPaused(q: Queryable, modelType: ModelType): Promise<boolean> {
  const r = (await q.query<{ enabled: boolean }>("select enabled from research.engines where key = $1", [engineKeyFor(modelType)])).rows[0];
  return r ? !r.enabled : false;
}
