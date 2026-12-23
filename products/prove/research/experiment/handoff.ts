/**
 * The hand-off from research to sales and learning: approved buyer profiles, predictions and the console's view of runs.
 * Split out of the research module's index.ts (review 2026-12-20, finding F-102) so a fix to one stage of an
 * experiment can't disturb the others. Other modules still reach it only through products/prove/research/index.ts.
 */
import "server-only";
import { assertCan, type Actor } from "@/platform/identity";
import { assertWritable, ReadOnlyAccount } from "@/platform/billing";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { predictionOf } from "../validation";
import * as R from "../repo";
import * as L from "../layer-repo";
import { businessView, type BusinessResult, type ModelType, type ResearchResult } from "../types";
import { tx, refuse, ok, Refusal, type Result } from "../tx";
import { Meta, NOT_FOUND, mustGet } from "./common";

// ---------- The hand-off to sales and learning ----------

const NO_BUYERS = "This experiment found no buyers to send to sales.";

/**
 * "Send buyer profile to sales": the marketing lead (or owner) approves the experiment's buyer profile for sales. Publishes
 * research.buyer_profile.approved with the profile and playbook seeds; the sales module builds a draft list from it.
 * Audited, and refused once already sent.
 */
export async function sendBuyerProfile(actor: Actor, meta: Meta, experimentId: string): Promise<Result<{ experimentId: string }>> {
  assertCan(actor, "marketing.approve", { tenantId: actor.tenantId });
  try {
    return await withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" }, async (q) => {
      await sendBuyerProfileIn(q, actor, experimentId, meta);
      return ok({ experimentId }, "Buyer profile sent to sales. A draft buyer list will be ready to review shortly.");
    });
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, error: e.message };
    if (e instanceof ReadOnlyAccount) return { ok: false, error: e.message };
    throw e;
  }
}

/**
 * The same inside the caller's transaction, for the marketing approvals inbox when a lead approves a member's request.
 * The caller has checked marketing.approve; the experiment must belong to the caller's business (RLS and tenant check).
 */
export async function sendBuyerProfileIn(q: Queryable, actor: Actor, experimentId: string, meta: Meta = { ip: "", userAgent: "" }): Promise<void> {
  assertCan(actor, "marketing.approve", { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!;
  const e = (await R.get(q, tenantId, experimentId, true)) ?? refuse(NOT_FOUND);
  if (e.status !== "complete" || !e.result) refuse("This experiment hasn’t finished yet, so there’s no buyer profile to send.");
  const p = e.result!.buyerProfile as ResearchResult["buyerProfile"] | null;
  if (!p || !p.jobTitles?.length) refuse(NO_BUYERS);
  const sent = (await q.query<{ at: Date | null }>("select sent_to_sales_at at from research.experiments where tenant_id = $1 and id = $2", [tenantId, e.id])).rows[0]?.at;
  if (sent) refuse("This buyer profile has already been sent to sales.");
  await assertWritable(q, tenantId, actor.role === "owner" ? "owner" : "team");
  await q.query("update research.experiments set sent_to_sales_at = now(), sent_to_sales_by = $3 where tenant_id = $1 and id = $2", [tenantId, e.id, actor.userId]);
  const r = e.result!;
  await publish(q, { type: "research.buyer_profile.approved", payload: {
    experimentId: e.id, modelType: e.modelType,
    profile: { industries: p!.industries, companySize: p!.companySize, locations: p!.locations, jobTitles: p!.jobTitles, signals: p!.signals.map((s) => ({ kind: s.kind, detail: s.detail })) },
    playbook: {
      objections: r.objections.slice(0, 8).map((o) => ({ label: o.label, detail: o.detail })),
      recommendations: r.recommendations.slice(0, 6).map((x) => ({ change: x.change, why: x.why })),
    },
  } });
  await audit(q, { action: "research.buyer_profile_sent", targetType: "research_experiment", targetId: e.id, ip: meta.ip, userAgent: meta.userAgent,
    metadata: { modelType: e.modelType, industries: p!.industries.length, titles: p!.jobTitles.length } });
}

/** Whether the "Send buyer profile to sales" button should show: finished, has buyers, not sent yet. */
export function hasBuyerProfile(actor: Actor, experimentId: string): Promise<Result<{ sendable: boolean; sent: boolean }>> {
  return tx(actor, async (c) => {
    const e = await mustGet(c, experimentId);
    const sent = !!(await c.q.query<{ at: Date | null }>("select sent_to_sales_at at from research.experiments where tenant_id = $1 and id = $2", [c.tenantId, e.id])).rows[0]?.at;
    const p = e.result?.buyerProfile as ResearchResult["buyerProfile"] | null | undefined;
    return ok({ sendable: e.status === "complete" && !!p?.jobTitles?.length && !sent, sent });
  });
}

/** What learning compares with reality. Read in the caller's transaction (RLS decides); null unless complete. */
export type Prediction = {
  experimentId: string; modelType: ModelType; predictionId: string | null;
  topObjections: { label: string; rank: number; share: number }[];
  bestSegments: string[];
  optionScores: { label: string; score: number }[];
};
/** The prediction recorded for an experiment, or null. */
export async function predictionFor(q: Queryable, experimentId: string): Promise<Prediction | null> {
  if (!R.isId(experimentId)) return null;
  const e = (await q.query<{ model_type: ModelType; result: ResearchResult }>(
    "select model_type, result from research.experiments where id = $1 and tenant_id = app.current_tenant() and status = 'complete'", [experimentId])).rows[0];
  if (!e) return null;
  // The calibration store holds what was predicted when the run finished; older runs (before the store) fall back to the result.
  const stored = await L.predictionRow(q, experimentId);
  const p = stored?.prediction ?? predictionOf(e.model_type, e.result);
  return {
    experimentId, modelType: e.model_type, predictionId: stored?.id ?? null,
    topObjections: p.topObjections, bestSegments: p.bestSegments, optionScores: p.optionScores,
  };
}

/** One ad the Ad test judged, for the Learning area's "predicted vs real" table (labels match the ads' option labels). */
export type AdCreative = { adId: string; label: string; format: string; hasFile: boolean; predictedRank: number; audienceScore: number; expertScore: number | null };
/**
 * The ads of one complete Ad test in the caller's business, in predicted order, for another module in the caller's
 * transaction (learning). Says whether each ad was a picture, video or sound file we looked at or listened to; no file
 * contents, names or links leave this module. Empty for any other model or an unknown experiment.
 */
export async function adCreatives(q: Queryable, experimentId: string): Promise<AdCreative[]> {
  if (!R.isId(experimentId)) return [];
  const e = (await q.query<{ inputs: { ads?: { id: string; name: string; format: string; imageAssetId?: string; mediaAssetId?: string }[] }; result: ResearchResult }>(
    "select inputs, result from research.experiments where id = $1 and tenant_id = app.current_tenant() and status = 'complete' and model_type = 'ad_test'", [experimentId])).rows[0];
  if (!e?.result?.adTest) return [];
  const inputs = new Map((e.inputs.ads ?? []).map((a) => [a.id, a]));
  return e.result.adTest.ads.map((a) => {
    const i = inputs.get(a.adId);
    return { adId: a.adId, label: (i?.name ?? a.name).slice(0, 300), format: i?.format ?? (a.media?.kind ?? "text"), hasFile: !!(i?.imageAssetId || i?.mediaAssetId),
      predictedRank: a.rank, audienceScore: a.overall, expertScore: a.critique?.score ?? null };
  });
}

/** The business view of a complete result, for another module in the caller's transaction (ad drafts). */
export async function resultForTenant(q: Queryable, experimentId: string): Promise<BusinessResult | null> {
  if (!R.isId(experimentId)) return null;
  const r = (await q.query<{ result: ResearchResult }>(
    "select result from research.experiments where id = $1 and tenant_id = app.current_tenant() and status = 'complete'", [experimentId])).rows[0];
  return r ? businessView(r.result) : null;
}

/** Platform only: which engine (and pinned commit) ran each experiment, for the console's accuracy per engine. */
export async function enginesForConsole(q: Queryable, experimentIds: string[]): Promise<Map<string, { engine: string; version: string }>> {
  const ids = experimentIds.filter(R.isId);
  if (!ids.length) return new Map();
  const rows = (await q.query<{ id: string; engine: string | null; version: string | null }>(
    "select id, engine_key engine, engine_commit version from research.console_runs($1::uuid[])", [ids])).rows;
  return new Map(rows.map((r) => [r.id, { engine: r.engine ?? "unknown", version: r.version ?? "unknown" }]));
}

/** Super admin console only: which engine ran an experiment, with the full run metadata and the credits. */
export async function runDetailsForConsole(actor: Actor, experimentId: string) {
  assertCan(actor, "platform.console");
  // Staff never read the experiment row itself (its brief, inputs and results need an open support session):
  // research.console_runs() returns only the run's operational columns.
  const e = await withPlatform({ userId: actor.userId }, (q) => R.consoleRun(q, experimentId));
  if (!e) return null;
  return { id: e.id, tenantId: e.tenantId, modelType: e.modelType, engine: e.engineKey, status: e.status, percent: e.percent, startedAt: e.startedAt,
    finishedAt: e.finishedAt, runMetadata: e.runMetadata, estimate: e.estimate, creditsHeld: e.creditsHeld, creditsCharged: e.creditsCharged, prepareFee: e.prepareFee };
}
