/**
 * Charging for searches by buying signal (pricing review 2026-12-05). The signals source bills us for every company it
 * returns (about 2¢ to 4¢), so a business pays `signals` credits (1) per company, the first time it sees that company.
 * The same company found again within SIGNAL_RECHARGE_DAYS (by a later search, a saved search refresh or the search
 * cache) is free. Demo results are free. When the balance can't cover every new company, only what it can pay for is
 * kept, and companies already paid for are always kept.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import * as Data from "@/modules/integrations/prospects";
import type { CompanyFilters } from "@/modules/integrations/prospects";
import * as Ledger from "@/modules/billing/ledger";
import { priceBook } from "@/modules/admin/price-book";

/** Price book operation charged per company found by a signal search. */
export const SIGNAL_OP = "signals";
/** Days after which a company seen again is charged again. */
export const SIGNAL_RECHARGE_DAYS = 90;
const DEFAULT_CREDITS = 1;

/**
 * The result of charging for signals: companies kept, those charged, credits used and how many were dropped for lack
 * of credits.
 */
export type SignalCharge<T> = { keep: T[]; charged: string[]; credits: number; dropped: number };

/** Charges for the companies in a signal search that this business hasn't paid for lately, and trims what it can't afford. */
export async function chargeSignalHits<T extends { ref: string; source?: string }>(q: Queryable, tenantId: string, actorUserId: string | null,
  filters: Partial<CompanyFilters>, hits: T[]): Promise<SignalCharge<T>> {
  const none: SignalCharge<T> = { keep: hits, charged: [], credits: 0, dropped: 0 };
  if (!Data.isSignalSearch(filters) || !hits.length) return none;
  const billable = [...new Set(hits.filter((h) => h.source && h.source !== "demo").map((h) => h.ref))];
  if (!billable.length) return none;
  const paid = new Set((await q.query<{ ref: string }>(`select ref from sales.companies where tenant_id = $1 and ref = any($2::text[])
    and signals_charged_at > now() - make_interval(days => $3)`, [tenantId, billable, SIGNAL_RECHARGE_DAYS])).rows.map((r) => r.ref));
  const fresh = billable.filter((r) => !paid.has(r));
  const each = Math.max(0, (await priceBook(q)).ops.find((o) => o.key === SIGNAL_OP)?.credits ?? DEFAULT_CREDITS);
  if (!fresh.length || !each) return { ...none, charged: fresh };
  const affordable = Math.min(fresh.length, Math.floor((await Ledger.spendableBalance(q, tenantId)) / each));
  const charged = fresh.slice(0, affordable);
  const unpaid = new Set(fresh.slice(affordable));
  const credits = Math.ceil(charged.length * each);
  if (credits) await Ledger.addEntry(q, { tenantId, delta: -credits, reason: `Signal search: ${charged.length} ${charged.length === 1 ? "company" : "companies"}`,
    kind: "usage", actorUserId, op: SIGNAL_OP, units: charged.length });
  return { keep: hits.filter((h) => !unpaid.has(h.ref)), charged, credits, dropped: unpaid.size };
}

/** Marks the charged companies (after they were saved for the business) so they're free for SIGNAL_RECHARGE_DAYS. */
export async function markSignalsCharged(q: Queryable, tenantId: string, refs: string[]): Promise<void> {
  if (refs.length) await q.query("update sales.companies set signals_charged_at = now() where tenant_id = $1 and ref = any($2::text[])", [tenantId, refs]);
}
