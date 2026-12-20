/**
 * Invoices from the lead screen, including mid-call: the rep picks the business's products, checks the email address
 * and sends. The payments module creates and sends it from the business's own account; this module keeps salespeople
 * to their own leads, respects opt-outs, and puts the invoice on the lead's timeline. A paid invoice wins the deal.
 */
import "server-only";
import type { Actor } from "@/modules/identity/permissions";
import type { Queryable } from "@/shared/db/client";
import type { DeliveredEvent } from "@/shared/events/contracts";
import { registerConsumer } from "@/shared/events/consume";
import { publish } from "@/shared/events/outbox";
import { isOptedOut } from "@/modules/privacy/optouts";
import * as P from "@/modules/payments";
import { log, ok, refuse, run, writable, type Meta, type Result } from "./common";
import { ownLead } from "./leads";
import * as R from "./repo";

/** What the invoice panel shows for one lead. */
export type InvoicePanel = {
  state: "ready" | "not_connected" | "setting_up" | "no_products";
  products: { id: string; name: string; price: string; unitCents: number; currency: string }[];
  invoices: { id: string; number: string | null; amount: string; status: P.InvoiceStatus; statusLabel: string; payUrl: string | null; pdfUrl: string | null;
    sentAt: Date; paidAt: Date | null; canVoid: boolean; lines: string; problem: string | null }[];
  blocked: string | null;
  email: string | null;
};

function guard<T>(fn: () => Promise<T>): Promise<T> {
  return fn().catch((e) => {
    if (e instanceof P.PaymentsError) return refuse(e.message, e.field);
    if (e instanceof P.PaymentsDown) return refuse(e.message);
    throw e;
  });
}

/**
 * The invoice panel on a lead: products, sent invoices and whether the business's Stripe is ready
 * (payments.invoice).
 */
export function invoicePanel(actor: Actor, leadId: string): Promise<Result<InvoicePanel | null>> {
  return run(actor, "payments.invoice", async (c) => {
    const l = await ownLead(c, leadId);
    if (!l) return ok(null);
    const acct = await P.account(c.q, c.tenantId);
    const products = await P.products(c.q, { activeOnly: true });
    const state: InvoicePanel["state"] = !acct || acct.status === "disconnected" ? "not_connected" : acct.status !== "ready" ? "setting_up" : products.length ? "ready" : "no_products";
    const optedOut = await isOptedOut(c.q, { email: l.email, phone: l.phone });
    const invoices = await P.invoicesForLead(c.q, l.id);
    return ok({
      state, email: l.email,
      blocked: optedOut ? `${l.name} asked not to be contacted, so invoices can’t be sent.` : null,
      products: products.map((p) => ({ id: p.id, name: p.name, price: P.money(p.unitAmountCents, p.currency), unitCents: p.unitAmountCents, currency: p.currency })),
      invoices: invoices.map((i) => ({ id: i.id, number: i.number, amount: P.money(i.amountCents, i.currency), status: i.status, statusLabel: P.INVOICE_STATUS_LABEL[i.status],
        payUrl: i.payUrl, pdfUrl: i.pdfUrl, sentAt: i.createdAt, paidAt: i.paidAt, canVoid: i.status === "open" && (c.isOwner || i.createdBy === c.userId),
        lines: i.lines.map((x) => (x.quantity > 1 ? `${x.name} × ${x.quantity}` : x.name)).join(", "), problem: i.status === "open" ? i.lastPaymentError : null })),
    });
  });
}

/** Sends an invoice from a lead through the business's own Stripe. Audited; Stripe holds the card details, never us. */
export function sendInvoice(actor: Actor, meta: Meta, input: { leadId: string; email: string; items: { productId: string; quantity: number }[]; dueDays?: number; note?: string }):
  Promise<Result<{ invoiceId: string; payUrl: string | null }>> {
  return run(actor, "payments.invoice", async (c) => {
    await writable(c);
    const l = (await ownLead(c, input?.leadId, { forWrite: true }))!;
    if (l.stage === "lost") refuse("This lead is closed as lost. Move it back to an open stage to invoice.");
    const email = String(input?.email ?? "").trim().toLowerCase();
    if (await isOptedOut(c.q, { email: email || l.email, phone: l.phone })) refuse(`${l.name} asked not to be contacted, so invoices can’t be sent.`);
    const inv = await guard(() => P.sendInvoice(c.q, actor, meta, { leadId: l.id, customerName: l.name, customerEmail: email, items: input.items, dueDays: input.dueDays, note: input.note }));
    const amount = P.money(inv.amountCents, inv.currency);
    await R.addActivity(c.q, c.tenantId, { leadId: l.id, userId: c.userId, kind: "invoice", outcome: null, notes: `Sent · ${amount} · ${inv.lines.map((x) => x.name).join(", ")}`.slice(0, 2000) });
    if (l.stage === "new" || l.stage === "contacted" || l.stage === "meeting") {
      await R.updateLead(c.q, c.tenantId, l.id, { stage: "proposal" });
      await publish(c.q, { type: "lead.stage_changed", payload: { leadId: l.id, from: l.stage, to: "proposal" } });
    }
    await log(c, meta, { action: "lead.invoice_sent", targetType: "lead", targetId: l.id, label: `Invoiced ${l.name} ${amount}`, field: "Invoice", after: "Sent" });
    return ok({ invoiceId: inv.id, payUrl: inv.payUrl }, `Invoice for ${amount} sent to ${email}`);
  });
}

/** Voids an unpaid invoice. Audited. */
export function voidInvoice(actor: Actor, meta: Meta, input: { invoiceId: string }): Promise<Result<undefined>> {
  return run(actor, "payments.invoice", async (c) => {
    const inv = await guard(() => P.voidInvoice(c.q, actor, meta, String(input?.invoiceId ?? "")));
    if (inv.leadId) {
      const l = await ownLead(c, inv.leadId);
      if (l) await R.addActivity(c.q, c.tenantId, { leadId: l.id, userId: c.userId, kind: "invoice", outcome: null, notes: `Voided · ${P.money(inv.amountCents, inv.currency)}` });
    }
    return ok(undefined, "Invoice voided. The customer can no longer pay it.");
  });
}

// ---------- Payments onto the lead's timeline ----------

/** Outbox consumer name for applying payment events to leads, so each event is handled once. */
export const PAYMENT_CONSUMER = "sales.payment-events";

/** A paid invoice closes the deal as won (if it isn't already) and feeds the learning loop through deal.won. */
export async function applyPaymentEvent(q: Queryable, e: DeliveredEvent): Promise<void> {
  const tenantId = e.tenantId!;
  const fresh = await q.query("insert into sales.event_receipts(tenant_id, event_id, consumer) values ($1,$2,$3) on conflict do nothing", [tenantId, e.id, PAYMENT_CONSUMER]);
  if (!fresh.rowCount) return;
  const p = e.payload as { leadId: string | null; amountCents?: number; currency?: string };
  const l = p.leadId ? await R.getLead(q, tenantId, p.leadId) : null;
  if (!l) return;
  if (e.type === "payments.invoice_failed") {
    await R.addActivity(q, tenantId, { leadId: l.id, userId: null, kind: "invoice", outcome: null, notes: "Payment didn’t go through. They can try again from the same link." });
    return;
  }
  const amount = P.money(p.amountCents ?? 0, p.currency ?? "usd");
  const won = l.stage !== "won";
  await R.addActivity(q, tenantId, { leadId: l.id, userId: null, kind: "invoice", outcome: null, notes: won ? `Paid · ${amount} · moved to Won` : `Paid · ${amount}` });
  if (!won) return;
  // The deal is worth at least what was paid.
  const valueCents = Math.max(l.valueCents, p.amountCents ?? 0);
  await R.updateLead(q, tenantId, l.id, { stage: "won", valueCents, lostReason: null, nextStep: "", nextAt: null });
  await publish(q, { type: "lead.stage_changed", tenantId, payload: { leadId: l.id, from: l.stage, to: "won" } });
  await publish(q, { type: "deal.won", tenantId, payload: { dealId: l.id, value: valueCents / 100 } });
}

registerConsumer({ name: PAYMENT_CONSUMER, types: ["payments.invoice_paid", "payments.invoice_failed"], handle: applyPaymentEvent });

