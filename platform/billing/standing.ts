/**
 * Whether a business may do new work, decided by its payments alone.
 *
 * - active: nothing overdue.
 * - grace: a payment failed less than PAYMENT_GRACE_DAYS ago. Everything keeps working; owners see a notice.
 * - read_only: the grace period ran out (or Stripe gave up retrying and marked the subscription unpaid).
 *   Selling, spending and new team members stop. Reading, exporting, billing, privacy requests, sign-in
 *   and account security keep working, incoming replies and calls are still saved, and nothing is deleted.
 *
 * Paying the overdue invoice (invoice.paid) clears it at once.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { getAccount, type BillingAccount } from "./accounts";

/** Days a business keeps working after a failed payment before it becomes read-only. Shown to owners. */
export const PAYMENT_GRACE_DAYS = 7;
const DAY = 86_400_000;

/** A business's payment standing: active, in its grace period after a failed payment, or read-only after it. */
export type Standing = { state: "active" | "grace" | "read_only"; failedAt: Date | null; graceEndsAt: Date | null; amountCents: number | null };

/** Works out the standing from the billing account. Pure, so it can be tested with any date. */
export function standingOf(acct: Pick<BillingAccount, "paymentFailedAt" | "failedAmountCents" | "subscriptionStatus">, now = new Date()): Standing {
  const failedAt = acct.paymentFailedAt;
  const graceEndsAt = failedAt ? new Date(failedAt.getTime() + PAYMENT_GRACE_DAYS * DAY) : null;
  const amountCents = acct.failedAmountCents;
  if (acct.subscriptionStatus === "unpaid") return { state: "read_only", failedAt, graceEndsAt, amountCents };
  if (!graceEndsAt) return { state: "active", failedAt: null, graceEndsAt: null, amountCents: null };
  return { state: now >= graceEndsAt ? "read_only" : "grace", failedAt, graceEndsAt, amountCents };
}

/** The business's standing now, read from its billing account. */
export async function standing(q: Queryable, tenantId: string): Promise<Standing> {
  return standingOf(await getAccount(q, tenantId));
}

/** Thrown by assertWritable. Each module's command wrapper turns it into a plain { ok: false } message. */
export class ReadOnlyAccount extends Error {
  constructor(public audience: "owner" | "team") {
    super(audience === "owner"
      ? "Your account is read-only because a payment is overdue. Update the card in Billing to carry on. Nothing has been deleted."
      : "Your business’s account is read-only because a payment is overdue. Ask your owner to update the card. Your work is safe.");
  }
}

/** Call first in any command that sells, spends credits or adds people. Takes the caller's transaction. */
export async function assertWritable(q: Queryable, tenantId: string, audience: "owner" | "team" = "team"): Promise<void> {
  if ((await standing(q, tenantId)).state === "read_only") throw new ReadOnlyAccount(audience);
}
