import type { Queryable } from "@/shared/db/client";

/**
 * The owner's monthly AI cap (AI layer map R4, part 3; owner's choice 2026-12-14): the most credits the business's AI
 * drafts may use in one calendar month. No cap unless the owner sets one. AI work is already paid in credits, so the
 * cap protects the owner's own spend: it stops AI drafts for the rest of the month, never anything else.
 *
 * It lives in billing because it is a spending rule on the one credit ledger (shared rules section 3); the ai module
 * asks it before charging, so no product keeps its own count.
 */

/**
 * The price-book ops the cap counts: drafts from the sales assistant and Autopilot, and call summaries. Research runs
 * are priced and approved per study with their own estimate, so they don't count against it.
 */
export const AI_CAP_OPS = ["ai", "ai_summary"] as const;
/** The highest cap an owner can set, matching the column's check. */
export const AI_CAP_MAX = 10_000_000;
/** Share of the cap at which the owner sees a warning on Billing. */
export const AI_CAP_WARN = 0.8;

/** The cap (null = none), the AI credits used since the start of this month, and whether the owner should be warned. */
export type AiCapStatus = { cap: number | null; used: number; warn: boolean; reached: boolean };

/** The first moment of this calendar month, the same boundary Billing's "Used this month" uses. */
export const monthStart = (now = new Date()) => new Date(now.getFullYear(), now.getMonth(), 1);

/** The business's cap and this month's AI use. One indexed read of the ledger, filtered to this business and month. */
export async function aiCapStatus(q: Queryable, tenantId: string): Promise<AiCapStatus> {
  const cap = (await q.query<{ ai_monthly_cap: number | null }>("select ai_monthly_cap from billing.accounts where tenant_id = $1", [tenantId])).rows[0]?.ai_monthly_cap ?? null;
  // Usage entries are negative deltas (what was charged); credits a super admin gives back are another kind and don't count.
  const used = Number((await q.query<{ used: string }>(
    `select coalesce(-sum(delta), 0) used from billing.credit_ledger
     where tenant_id = $1 and kind = 'usage' and op = any($2) and created_at >= $3`, [tenantId, AI_CAP_OPS, monthStart()])).rows[0].used);
  const u = Math.max(0, used);
  return { cap, used: u, warn: cap !== null && u >= cap * AI_CAP_WARN, reached: cap !== null && u >= cap };
}

/**
 * True when a paid AI draft of `credits` still fits under the cap (always true without one, or when it's free). With a
 * cap set it first takes a lock on this business's AI charges for the rest of the transaction, so drafts charged at
 * the same moment are counted one after another and can't all slip under the cap together (S-121). Call it in the
 * transaction that charges.
 */
export async function aiCapAllows(q: Queryable, tenantId: string, credits: number): Promise<boolean> {
  if (credits <= 0) return true;
  const cap = (await q.query<{ ai_monthly_cap: number | null }>("select ai_monthly_cap from billing.accounts where tenant_id = $1", [tenantId])).rows[0]?.ai_monthly_cap ?? null;
  if (cap === null) return true;
  await q.query("select pg_advisory_xact_lock(hashtextextended('billing.ai_cap:' || $1, 0))", [tenantId]);
  const s = await aiCapStatus(q, tenantId);
  return s.cap === null || s.used + credits <= s.cap;
}

/** Saves the cap (null removes it). The caller checks billing.manage and writes the audit entry in the same transaction. */
export async function saveAiCap(q: Queryable, tenantId: string, cap: number | null): Promise<number | null> {
  const before = (await q.query<{ ai_monthly_cap: number | null }>("select ai_monthly_cap from billing.accounts where tenant_id = $1", [tenantId])).rows[0]?.ai_monthly_cap ?? null;
  await q.query(`insert into billing.accounts(tenant_id, ai_monthly_cap) values ($1, $2)
    on conflict (tenant_id) do update set ai_monthly_cap = excluded.ai_monthly_cap, updated_at = now()`, [tenantId, cap]);
  return before;
}
