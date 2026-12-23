/**
 * The cost estimate a person accepts before a run, priced from the price book and the plan's research limits.
 * Split out of the research module's index.ts (review 2026-12-20, finding F-102) so a fix to one stage of an
 * experiment can't disturb the others. Other modules still reach it only through products/prove/research/index.ts.
 */
import "server-only";
import { createHash } from "node:crypto";
import { type Actor } from "@/platform/identity";
import { recordResearchSpend } from "@/products/launch/marketing";
import * as Ledger from "@/platform/billing";
import { priceBook } from "@/platform/admin";
import { type ResearchSettings } from "@/platform/admin";
import { SYSTEM_USER_ID } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { groupsFor, profileFor, protocolFor, type PlanShape } from "../profiles";
import * as R from "../repo";
import * as L from "../layer-repo";
import { panelView } from "../types";
import { tx, refuse, ok, type Result } from "../tx";
import { FALLBACK_TOKEN_PRICE, TOKEN_OP, mustGet, settings } from "./common";
import { planCap } from "./focus-group";

// ---------- Cost ----------

/** What a run is estimated to cost, held until it finishes. */
export type CostEstimate = { estimateId: string; credits: number; personas: number; rounds: number };

/** The live price of research tokens from the price book, or the fallback until one is published. */
export async function tokenPrice(q: Queryable) {
  const op = (await priceBook(q)).ops.find((o) => o.key === TOKEN_OP);
  return { version: (await priceBook(q)).version, credits: op?.credits ?? FALLBACK_TOKEN_PRICE.credits, cost: op?.cost ?? FALLBACK_TOKEN_PRICE.cost };
}

/** Works out a run's cost from the approved focus group, rounds and token price, and stores it as the estimate a person accepts. */
export async function computeEstimate(c: { q: Queryable; tenantId: string }, e: R.Experiment, g: L.FocusGroupRow, s: ResearchSettings): Promise<R.Estimate> {
  const snap = g.snapshot!;
  const personas = snap.personas.length;
  const cap = await planCap(c, s);
  const prof = profileFor(e.modelType);
  const pv = panelView(e.inputs);
  const rounds = pv.rounds;
  if (rounds > Math.min(cap.maxRounds, prof.maxRounds)) refuse(`Your plan allows up to ${Math.min(cap.maxRounds, prof.maxRounds)} discussion rounds. Lower the rounds, or upgrade your plan.`);
  const evidence = (await L.evidenceFor(c.q, c.tenantId, e.id)).length;
  const proto = protocolFor(pv, personas);
  const shape: PlanShape = { personas, groups: Math.max(snap.groups.length, groupsFor(personas)), rounds, interviews: proto.interviews, questions: pv.questions.length,
    options: pv.options.length, evidence };
  const w = prof.estimate(e.inputs, shape);
  const price = await tokenPrice(c.q);
  const credits = Math.max(1, Math.ceil((w.tokens / 1000) * price.credits));
  const costCents = Math.ceil((w.tokens / 1000) * price.cost * 100);
  const estimateId = createHash("sha256").update(JSON.stringify({ e: e.id, a: g.approvedAt, shape, w, price, cap })).digest("hex").slice(0, 24);
  return { estimateId, tokens: w.tokens, llmCalls: w.llmCalls, credits, costCents, personas, rounds };
}

/** What the run will cost at most, in credits. Shown before the run; run() needs this estimate's id. Needs an approved group. */
export async function estimateCost(actor: Actor, experimentId: string): Promise<Result<CostEstimate>> {
  const s = await settings();
  return tx(actor, async (c) => {
    const e = await mustGet(c, experimentId, true);
    const g = await L.focusGroup(c.q, c.tenantId, e.id);
    if (!g || g.status !== "approved") refuse("Approve the focus group first, then we can work out the cost.");
    const est = await computeEstimate(c, e, g!, s);
    await L.saveEstimate(c.q, c.tenantId, e.id, est);
    return ok({ estimateId: est.estimateId, credits: est.credits, personas: est.personas, rounds: est.rounds }, `Up to ${est.credits} credits`);
  });
}

/** Releases a run's held credits, keeping only what was actually charged, so unused credits always come back. */
export async function refundHeld(q: Queryable, tenantId: string, id: string, reason: string, charged = 0): Promise<number> {
  const held = await L.settle(q, tenantId, id, charged);
  const back = held - Math.min(charged, held);
  if (back > 0) {
    await Ledger.addEntry(q, { tenantId, delta: back, reason, kind: "refund", actorUserId: null, op: TOKEN_OP });
    // What comes back also comes off the marketing department's month. Background work acts for the business as the system.
    await recordResearchSpend(q, { userId: SYSTEM_USER_ID, tenantId, role: "owner" }, { experimentId: id, credits: -back });
  }
  return back;
}

/**
 * Gives back the prepare fee of a preparation that failed or was stopped: the business got no focus group for it, and
 * it pays again when it tries again. Every earlier failed try was already given back, so with no focus group the whole
 * recorded fee is this try's. With one (it was being built again) only this try's fee goes back.
 */
export async function refundPrepareFee(q: Queryable, e: R.Experiment, s: ResearchSettings): Promise<void> {
  if (e.prepareFee <= 0) return;
  const builtBefore = (await L.focusGroup(q, e.tenantId, e.id)) !== null;
  const back = builtBefore ? Math.min(e.prepareFee, s.prepareFeeCredits) : e.prepareFee;
  if (back <= 0) return;
  await L.setPrepareFee(q, e.tenantId, e.id, -back);
  await Ledger.addEntry(q, { tenantId: e.tenantId, delta: back, reason: "Research: evidence and personas not finished, credits returned", kind: "refund", actorUserId: null, op: "research_prepare" });
}
