/**
 * How a business's own phone system finds which lead a call was with. Leads belong to sales, and sales imports
 * integrations to place calls, so integrations calling into sales made an import loop (review 2026-12-20, finding
 * F-100, step 3). Sales registers its lookup here when it loads (products/launch/sales/calls.ts) and integrations never
 * imports sales. The webhook routes load sales, so the lookup is there whenever a provider reports a call.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";

/** Finds the lead with this phone number in the current business transaction. Ids only. */
export type LeadFinder = (q: Queryable, phoneE164: string, repUserId: string | null) => Promise<{ leadId: string; ownerId: string } | null>;

let finder: LeadFinder | null = null;

/** Sales calls this when it loads. Returns a function that puts back the previous lookup (for tests). */
export function registerLeadFinder(f: LeadFinder): () => void {
  const before = finder;
  finder = f;
  return () => { finder = before; };
}

/**
 * The lead for a phone number. Throws when sales hasn't registered its lookup: the webhook then fails and is retried,
 * rather than every call quietly landing without its lead.
 */
export async function findLeadByPhone(q: Queryable, phoneE164: string, repUserId: string | null): Promise<{ leadId: string; ownerId: string } | null> {
  if (!finder) throw new Error("No lead lookup registered: load @/products/launch/sales before handling calls");
  return finder(q, phoneE164, repUserId);
}
