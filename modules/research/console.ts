import "server-only";
import { z } from "zod";
import { assertCan, type Actor } from "@/modules/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { tenantNames } from "@/modules/identity/directory";
import { researchCreditsByTenant } from "@/modules/billing/ledger";
import { priceBook } from "@/modules/admin/console";
import { modelsByEngine } from "./engine";
import { allPlanLimits, monthStart, type PlanLimits } from "./limits";
import { researchSettings } from "@/modules/admin/research-settings";
import { writeResearchSettings } from "@/modules/admin/commands";
import { modelName } from "./models";

/**
 * The super admin's research console: engines (health, versions, queue, run time, failure rate, cost per run, on/off,
 * rollback), usage and margin by business, and research limits per plan. Platform staff only (platform.research).
 * Nothing here reads a business's brief, audience or results: only counts, durations, tokens and cost.
 */
export type Result<T = undefined> = { ok: true; message: string; data: T } | { ok: false; error: string; field?: string };
/** The caller's IP and user agent, for the audit log. */
export type Meta = { ip: string; userAgent: string };

class Refusal extends Error {}
const refuse = (m: string): never => { throw new Refusal(m); };
const ok = <T>(data: T, message = "Done"): Result<T> => ({ ok: true, message, data });

async function platform<T>(actor: Actor, fn: (q: Queryable) => Promise<T>): Promise<T> {
  assertCan(actor, "platform.research");
  return withPlatform({ userId: actor.userId }, fn);
}
async function command<T>(actor: Actor, fn: (q: Queryable) => Promise<Result<T>>): Promise<Result<T>> {
  assertCan(actor, "platform.research");
  try { return await withPlatform({ userId: actor.userId }, fn); }
  catch (e) {
    if (e instanceof Refusal) return { ok: false, error: e.message };
    if (e instanceof z.ZodError) { const i = e.issues[0]; return { ok: false, error: i?.message ?? "Check the details and try again.", field: i?.path.join(".") || undefined }; }
    throw e;
  }
}

// ---------- Engines ----------

/** An engine service's health as the console shows it. */
export type HealthState = "ok" | "down" | "not_connected";
/** One research engine in the super admin console: switched on or off, pinned and previous versions, health. */
export type EngineRow = {
  key: string; name: string; enabled: boolean; disabledReason: string | null; pinnedVersion: string | null; previousVersion: string | null;
  models: string[]; health: { state: HealthState; checkedAt: Date; detail: string }; queue: number; running: number;
  runs30d: number; failed30d: number; failureRate: number; avgRunMs: number | null; costPerRunCents: number | null; updatedAt: Date;
};

/** Where an engine service lives: RESEARCH_<KEY>_URL, the same variable its adapter uses. The mock is built in. */
const urlFor = (key: string) => process.env[`RESEARCH_${key.toUpperCase()}_URL`] ?? "";
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
let http: Fetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(3000) });
/** Tests only: replace the health check's fetch (null puts the real one back). */
export function setHealthFetchForTests(f: Fetch | null) { http = f ?? ((url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(3000) })); }

async function health(key: string): Promise<EngineRow["health"]> {
  const checkedAt = new Date();
  if (key === "mock") return { state: "ok", checkedAt, detail: "Built in" };
  const base = urlFor(key);
  if (!base) return { state: "not_connected", checkedAt, detail: `Set RESEARCH_${key.toUpperCase()}_URL to connect it` };
  try {
    const r = await http(new URL("/health", base).toString(), { headers: { accept: "application/json" } });
    return r.ok ? { state: "ok", checkedAt, detail: "Answering" } : { state: "down", checkedAt, detail: `Health check answered ${r.status}` };
  } catch {
    return { state: "down", checkedAt, detail: "No answer within 3 seconds" };
  }
}

type EngineDb = { key: string; name: string; enabled: boolean; disabled_reason: string | null; pinned_version: string | null; previous_version: string | null; updated_at: Date };
type StatsDb = { engine_key: string; runs: number; failed: number; avg_ms: number | null; cost: number | null };

/** Every engine with its health and the last 30 days' runs. Health checks run in parallel, outside the transaction. */
export async function engines(actor: Actor): Promise<EngineRow[]> {
  const { rows, stats, queue, running } = await platform(actor, async (q) => {
    const rows = (await q.query<EngineDb>("select * from research.engines order by key = 'mock', name")).rows;
    const stats = (await q.query<StatsDb>(`select engine_key, count(*)::int runs, count(*) filter (where status = 'failed')::int failed,
        avg(extract(epoch from finished_at - started_at) * 1000) filter (where status = 'complete' and started_at is not null)::float avg_ms,
        avg((result->'runMetadata'->'cost'->>'amountCents')::numeric) filter (where status = 'complete')::float cost
      from research.experiments where engine_key is not null and finished_at >= now() - interval '30 days' and status in ('complete','failed') group by 1`)).rows;
    // Queued: waiting for an engine. Running: started on one. Queued runs don't have an engine yet, so they count against the route.
    const queue = (await q.query<{ model_type: string; engine_key: string | null; n: number }>(`select model_type, engine_key, count(*)::int n from research.experiments
      where status = 'queued' group by 1, 2`)).rows;
    const running = (await q.query<{ engine_key: string; n: number }>(`select engine_key, count(*)::int n from research.experiments
      where engine_key is not null and status in ('building_personas','individual_evaluation','group_discussion','adversarial_review','interviews','synthesising') group by 1`)).rows;
    return { rows, stats, queue, running };
  });
  const routes = modelsByEngine();
  const routeOf = new Map<string, string>();
  for (const [k, ms] of routes) for (const m of ms) routeOf.set(m, k);
  const checks = await Promise.all(rows.map((r) => health(r.key)));
  return rows.map((r, i) => {
    const s = stats.find((x) => x.engine_key === r.key);
    const runs = s?.runs ?? 0, failed = s?.failed ?? 0;
    return {
      key: r.key, name: r.name, enabled: r.enabled, disabledReason: r.disabled_reason, pinnedVersion: r.pinned_version, previousVersion: r.previous_version,
      models: (routes.get(r.key) ?? []).map(modelName), health: checks[i],
      queue: queue.filter((x) => (x.engine_key ?? routeOf.get(x.model_type)) === r.key).reduce((a, x) => a + x.n, 0),
      running: running.find((x) => x.engine_key === r.key)?.n ?? 0,
      runs30d: runs, failed30d: failed, failureRate: runs ? failed / runs : 0,
      avgRunMs: s?.avg_ms == null ? null : Math.round(s.avg_ms), costPerRunCents: s?.cost == null ? null : Math.round(s.cost), updatedAt: r.updated_at,
    };
  });
}

const Reason = z.string().trim().min(8, "Give a reason of at least 8 characters, for the audit log").max(300, "Keep the reason under 300 characters");
const Key = z.string().regex(/^[a-z0-9_]{1,40}$/, "That engine doesn’t exist");
const engineRow = async (q: Queryable, key: string) =>
  (await q.query<EngineDb>("select * from research.engines where key = $1 for update", [key])).rows[0] ?? refuse("That engine doesn’t exist.");

/** Turns an engine on or off for every business. Off: new runs of its models are refused; runs already going finish. */
export function setEngineEnabled(actor: Actor, meta: Meta, input: { key: string; enabled: boolean; reason: string }): Promise<Result<undefined>> {
  return command(actor, async (q) => {
    const key = Key.parse(input.key);
    const reason = Reason.parse(input.reason);
    const e = await engineRow(q, key);
    if (e.enabled === input.enabled) refuse(input.enabled ? `${e.name} is already on.` : `${e.name} is already off.`);
    await q.query("update research.engines set enabled = $2, disabled_reason = $3, updated_by = $4, updated_at = now() where key = $1",
      [key, input.enabled, input.enabled ? null : reason, actor.userId]);
    await audit(q, { action: input.enabled ? "research.engine_enabled" : "research.engine_disabled", targetType: "research_engine", targetId: key,
      ip: meta.ip, userAgent: meta.userAgent, metadata: { reason } });
    return ok(undefined, input.enabled ? `${e.name} is on. New runs can use it.` : `${e.name} is off. New runs of its models are paused.`);
  });
}

/**
 * Rolls an engine back to its previous pinned version (the two swap, so a second rollback undoes the first). The engine
 * service is redeployed at that pin by the deploy pipeline; this records the decision and what the console shows.
 */
export function rollbackEngine(actor: Actor, meta: Meta, input: { key: string; reason: string }): Promise<Result<undefined>> {
  return command(actor, async (q) => {
    const key = Key.parse(input.key);
    const reason = Reason.parse(input.reason);
    const e = await engineRow(q, key);
    if (!e.previous_version) refuse(`${e.name} has no previous pinned version to roll back to.`);
    await q.query("update research.engines set pinned_version = previous_version, previous_version = pinned_version, updated_by = $2, updated_at = now() where key = $1", [key, actor.userId]);
    await audit(q, { action: "research.engine_rolled_back", targetType: "research_engine", targetId: key, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { from: e.pinned_version, to: e.previous_version, reason } });
    return ok(undefined, `${e.name} is pinned to ${e.previous_version} again.`);
  });
}

// ---------- Usage and margin by business ----------

/** One business's research usage this month: experiments, tokens, cost, credits, revenue and margin. */
export type UsageRow = { tenantId: string; name: string; experiments: number; failed: number; tokens: number; costCents: number; credits: number; revenueCents: number; marginCents: number };

/**
 * Per business for a calendar month (default this month): experiments, tokens and engine cost (from run metadata),
 * research credits charged (billing ledger) and margin = credits × credit value − cost.
 */
export async function usageByBusiness(actor: Actor, opts: { month?: string }): Promise<UsageRow[]> {
  return platform(actor, async (q) => {
    const m = /^(\d{4})-(\d{2})$/.exec(opts.month ?? "");
    const from = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)) : monthStart();
    const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));
    const runs = (await q.query<{ tenant_id: string; n: number; failed: number; tokens: string; cost: string }>(`select tenant_id, count(*)::int n,
        count(*) filter (where status = 'failed')::int failed,
        coalesce(sum((result->'runMetadata'->'tokens'->>'total')::bigint), 0) tokens,
        coalesce(sum((result->'runMetadata'->'cost'->>'amountCents')::bigint), 0) cost
      from research.experiments where created_at >= $1 and created_at < $2 group by 1`, [from, to])).rows;
    const credits = await researchCreditsByTenant(q, from, to);
    const ids = [...new Set([...runs.map((r) => r.tenant_id), ...credits.keys()])];
    const names = await tenantNames(q, ids);
    const unitCents = Math.round((await priceBook(q)).unit * 100 * 1000) / 1000;
    return ids.map((id) => {
      const r = runs.find((x) => x.tenant_id === id);
      const c = credits.get(id) ?? 0;
      const cost = Number(r?.cost ?? 0), revenue = Math.round(c * unitCents);
      return { tenantId: id, name: names.get(id) ?? "Unknown business", experiments: r?.n ?? 0, failed: r?.failed ?? 0, tokens: Number(r?.tokens ?? 0),
        costCents: cost, credits: c, revenueCents: revenue, marginCents: revenue - cost };
    }).sort((a, b) => b.experiments - a.experiments || a.name.localeCompare(b.name));
  });
}

// ---------- Seeing and listening (the media service) ----------

/** Why files were refused, by the media service's reason codes (counted from the plain message we keep). */
const REFUSAL_KINDS = { virus: /virus/i, type: /type|kind|isn’t a/i, size: /size|large/i, length: /long|minutes/i, unreadable: /read|damaged|open/i } as const;
/** One business's use of seeing and listening in a month. */
export type MediaUsageRow = { tenantId: string; name: string; ready: number; refused: number; waiting: number; voice: number; minutes: number; briefs: number; tokens: number; storageBytes: number };
/** The console's "Seeing and listening" card. */
export type MediaOverview = {
  health: EngineRow["health"]; ready: number; refused: number; waiting: number; minutes: number; tokens: number; storageBytes: number;
  refusedBy: Record<keyof typeof REFUSAL_KINDS | "other", number>; businesses: MediaUsageRow[];
};

/**
 * The media service (pictures, video and sound) for the month: its health, files looked at, refused (by reason) and
 * waiting, minutes watched and heard, smart briefs suggested, AI tokens used, and storage held, per business.
 * Counts only: no file, transcript or brief text. Seeing uses the chat model on the Research AI model card (it must
 * accept pictures); speech-to-text runs inside the service.
 */
export async function seeingAndListening(actor: Actor, opts: { month?: string }): Promise<MediaOverview> {
  const data = await platform(actor, async (q) => {
    const m = /^(\d{4})-(\d{2})$/.exec(opts.month ?? "");
    const from = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)) : monthStart();
    const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));
    const files = (await q.query<{ tenant_id: string; ready: number; refused: number; waiting: number; voice: number; seconds: string; tokens: string }>(`select a.tenant_id,
        count(*) filter (where a.purpose = 'research' and a.status = 'ready')::int ready,
        count(*) filter (where a.status = 'refused')::int refused,
        count(*) filter (where a.purpose = 'research' and a.status in ('uploaded','checking'))::int waiting,
        count(*) filter (where a.purpose = 'voice')::int voice,
        coalesce(sum(e.duration_ms), 0) / 1000.0 seconds, coalesce(sum(e.tokens), 0) tokens
      from research.media_assets a left join research.creative_evidence e on e.tenant_id = a.tenant_id and e.asset_id = a.id
      where a.created_at >= $1 and a.created_at < $2 group by 1`, [from, to])).rows;
    const briefs = (await q.query<{ tenant_id: string; n: number; tokens: string }>(`select tenant_id, count(*)::int n, coalesce(sum(tokens), 0) tokens from research.briefs
      where suggested_at >= $1 and suggested_at < $2 group by 1`, [from, to])).rows;
    // Storage is what is held now, whatever month is shown.
    const storage = (await q.query<{ tenant_id: string; bytes: string }>("select tenant_id, coalesce(sum(bytes), 0) bytes from research.media_assets where status <> 'uploading' group by 1")).rows;
    const refusals = (await q.query<{ refusal: string | null; n: number }>("select refusal, count(*)::int n from research.media_assets where status = 'refused' and created_at >= $1 and created_at < $2 group by 1", [from, to])).rows;
    const ids = [...new Set([...files.map((r) => r.tenant_id), ...briefs.map((r) => r.tenant_id)])];
    return { files, briefs, storage, refusals, names: await tenantNames(q, ids), ids };
  });
  const businesses = data.ids.map((id): MediaUsageRow => {
    const f = data.files.find((x) => x.tenant_id === id), b = data.briefs.find((x) => x.tenant_id === id);
    return { tenantId: id, name: data.names.get(id) ?? "Unknown business", ready: f?.ready ?? 0, refused: f?.refused ?? 0, waiting: f?.waiting ?? 0, voice: f?.voice ?? 0,
      minutes: Math.round(Number(f?.seconds ?? 0) / 60), briefs: b?.n ?? 0, tokens: Number(f?.tokens ?? 0) + Number(b?.tokens ?? 0),
      storageBytes: Number(data.storage.find((x) => x.tenant_id === id)?.bytes ?? 0) };
  }).sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
  const refusedBy = { virus: 0, type: 0, size: 0, length: 0, unreadable: 0, other: 0 };
  for (const r of data.refusals) {
    const k = (Object.keys(REFUSAL_KINDS) as (keyof typeof REFUSAL_KINDS)[]).find((x) => REFUSAL_KINDS[x].test(r.refusal ?? ""));
    refusedBy[k ?? "other"] += r.n;
  }
  const sum = (k: keyof MediaUsageRow) => businesses.reduce((a, x) => a + (x[k] as number), 0);
  return {
    health: await health("media"), ready: sum("ready"), refused: sum("refused"), waiting: sum("waiting"), minutes: sum("minutes"), tokens: sum("tokens"),
    storageBytes: data.storage.reduce((a, x) => a + Number(x.bytes), 0), refusedBy, businesses,
  };
}

// ---------- Plan limits ----------

/** A plan's research limits. */
export type PlanLimitRow = PlanLimits & { planKey: string; planName: string; isDefault: boolean };

/** Research limits per plan (platform.research). */
export async function planLimits(actor: Actor): Promise<PlanLimitRow[]> {
  return platform(actor, async (q) => {
    const plans = (await priceBook(q)).plans;
    const set = await allPlanLimits(q, plans.map((p) => p.key), await researchSettings(q));
    return plans.map((p) => ({ planKey: p.key, planName: p.name, ...set.get(p.key)! }));
  });
}

const Limits = z.object({
  planKey: z.string().min(1).max(40),
  maxExperimentsMonth: z.number().int("Whole numbers only").min(0, "Experiments a month can't be below 0").max(10000, "Up to 10,000 experiments a month"),
  maxPersonas: z.number().int("Whole numbers only").min(5, "At least 5 personas").max(200, "Up to 200 personas"),
  maxRounds: z.number().int("Whole numbers only").min(1, "At least 1 round").max(5, "Up to 5 rounds"),
  maxAdsPerTest: z.number().int("Whole numbers only").min(1, "At least 1 ad per test").max(20, "Up to 20 ads per test"),
}).strict();

/** Sets a plan's research limits (platform.research), with an audit entry. */
export function setPlanLimits(actor: Actor, meta: Meta, input: z.input<typeof Limits>): Promise<Result<undefined>> {
  return command(actor, async (q) => {
    const p = Limits.parse(input);
    const plan = (await priceBook(q)).plans.find((x) => x.key === p.planKey) ?? refuse("That plan doesn’t exist.");
    const s = await researchSettings(q);
    const { isDefault: _d, ...before } = (await allPlanLimits(q, [p.planKey], s)).get(p.planKey)!;
    void _d;
    await q.query(`insert into research.plan_limits(plan_key, max_experiments_month, max_ads_per_test, updated_by)
      values ($1,$2,$3,$4) on conflict (plan_key) do update set max_experiments_month = excluded.max_experiments_month,
      max_ads_per_test = excluded.max_ads_per_test, updated_by = excluded.updated_by, updated_at = now()`,
      [p.planKey, p.maxExperimentsMonth, p.maxAdsPerTest, actor.userId]);
    // Focus group size and rounds are the shared research layer's plan caps: saved there, in this same transaction.
    await writeResearchSettings(q, actor, meta, { planCaps: { ...s.planCaps, [p.planKey]: { maxPersonas: p.maxPersonas, maxRounds: p.maxRounds } } });
    const after = { maxExperimentsMonth: p.maxExperimentsMonth, maxPersonas: p.maxPersonas, maxRounds: p.maxRounds, maxAdsPerTest: p.maxAdsPerTest };
    await audit(q, { action: "research.plan_limits_changed", targetType: "plan", targetId: p.planKey, ip: meta.ip, userAgent: meta.userAgent, metadata: { before, after } });
    return ok(undefined, `Research limits for ${plan.name} saved. They apply from the next experiment.`);
  });
}
