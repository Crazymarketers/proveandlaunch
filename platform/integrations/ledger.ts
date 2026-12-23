/**
 * One row per billable lookup for a business: what was looked up (the provider's opaque id, never a name or address),
 * which provider (or our store) answered, what it cost us and how many credits the business was charged. Written in
 * the caller's transaction, so a lookup the caller rolls back is never billed. The app can only add rows.
 */
import "server-only";
import { z } from "zod";
import type { Queryable } from "@/shared/db/client";

/** Who answered a lookup: a provider, our own store (no charge to us) or demo data. */
export type ServedFrom = "provider" | "store" | "mock";
const Entry = z.object({
  operation: z.string().min(1).max(40), subjectRef: z.string().min(1).max(200), providerKey: z.string().min(1).max(60),
  servedFrom: z.enum(["provider", "store", "mock"]), costCents: z.number().int().min(0).max(1_000_000), creditsCharged: z.number().int().min(0).max(100_000),
  jobId: z.number().int().positive().nullish(),
});
/** One provider lookup to record: business, provider, operation, credits and cost. */
export type LookupEntry = z.input<typeof Entry>;

/** Records one provider lookup in the cost ledger (for cost per business and margins). */
export async function recordLookup(q: Queryable, entry: LookupEntry): Promise<void> {
  const e = Entry.parse(entry);
  await q.query(`insert into integrations.lookup_ledger(tenant_id, user_id, operation, subject_ref, provider_key, served_from, cost_cents, credits_charged, job_id)
    values (app.current_tenant(), app.current_user_id(), $1, $2, $3, $4, $5, $6, $7)`, [e.operation, e.subjectRef, e.providerKey, e.servedFrom, e.costCents, e.creditsCharged, e.jobId ?? null]);
}

/** The current business's lookups and credits per operation, for its own usage screens. No provider names. */
export async function usageForTenant(q: Queryable, from: Date, to: Date): Promise<{ operation: string; lookups: number; credits: number }[]> {
  return (await q.query<{ operation: string; lookups: number; credits: number }>(`select operation, count(*)::int lookups, sum(credits_charged)::int credits
    from integrations.lookup_ledger where tenant_id = app.current_tenant() and at >= $1 and at < $2 group by 1 order by 1`, [from, to])).rows;
}

/** Console only (platform transaction): lookups, our cost and credits charged per provider. */
export async function costByProvider(q: Queryable, from: Date, to: Date): Promise<{ providerKey: string; lookups: number; costCents: number; credits: number }[]> {
  return (await q.query<{ providerKey: string; lookups: number; costCents: number; credits: number }>(`select provider_key "providerKey", count(*)::int lookups,
    sum(cost_cents)::int "costCents", sum(credits_charged)::int credits from integrations.lookup_ledger where at >= $1 and at < $2 group by 1 order by 1`, [from, to])).rows;
}
