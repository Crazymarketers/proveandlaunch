/**
 * Billing receipts by platform email. When an invoice is paid (billing.invoice_paid, published by the Stripe webhook),
 * each owner of the business gets a receipt. Runs in the business's own transaction. The mail key is fixed per invoice
 * and owner, so a retried event never sends a receipt twice. With platform email not set up yet, nothing is sent.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { registerConsumer } from "@/shared/events/consume";
import type { DeliveredEvent } from "@/shared/events/contracts";
import { mailConfigured, sendMail } from "@/shared/mail/mailer";
import { getTenant, listOwners, userEmails } from "@/modules/identity/directory";

/** Outbox consumer name for sending receipts, so each paid invoice's receipt is handled once. */
export const RECEIPTS_CONSUMER = "billing.receipts";
const safeKey = (s: string) => s.replace(/[^A-Za-z0-9:_.-]/g, "_").slice(0, 200);

/**
 * Emails each owner a receipt for a paid invoice, once (fixed mail key per invoice and owner). Returns how many were
 * sent.
 */
export async function sendReceipt(q: Queryable, e: DeliveredEvent<"billing.invoice_paid">): Promise<number> {
  if (!mailConfigured() || !e.tenantId) return 0;
  const p = e.payload;
  const business = (await getTenant(q, e.tenantId))?.name ?? "your business";
  const owners = await listOwners(q, e.tenantId);
  const emails = await userEmails(q, owners.map((o) => o.id));
  let n = 0;
  for (const o of owners) {
    const to = emails.get(o.id);
    if (!to) continue;
    await sendMail({ to, template: "billing_receipt", tenantId: e.tenantId, key: safeKey(`receipt:${p.invoiceId}:${o.id}`),
      data: { business, amountCents: p.amountCents, currency: p.currency, number: p.number, paidAt: new Date(p.paidAt), url: p.hostedUrl } });
    n++;
  }
  return n;
}

registerConsumer({ name: RECEIPTS_CONSUMER, types: ["billing.invoice_paid"], handle: async (q, e) => { await sendReceipt(q, e as DeliveredEvent<"billing.invoice_paid">); } });
