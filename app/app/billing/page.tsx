/**
 * Page `/app/billing`. Design: flow-biz-08-billing. The owner's plan, credit balance, usage and invoices in one place.
 * Permission checked on the server: `billing.manage`.
 */
import type { Metadata } from "next";
import { billing } from "@/platform/business/overview";
import { OwnerOnly } from "@/components/business/OwnerOnly";
import { dayMonth, fullDate, money, num } from "@/shared/format";
import { asOwner, ownerPage } from "../owner";
import { BillingView } from "./BillingView";
import { getTenant, pendingProductRequests } from "@/platform/identity/directory";
import { PRODUCTS, PRODUCT_INFO } from "@/platform/identity/entitlements";

export const metadata: Metadata = { title: "Billing" };

export default async function Billing({ searchParams }: PageProps<"/app/billing">) {
  const actor = await ownerPage("billing.manage");
  if (!actor) return <OwnerOnly />;
  const b = await asOwner(actor, (q, t) => billing(q, t));
  const sp = await searchParams;
  // Products fail on their own card: without them the card just doesn't show.
  const products = await asOwner(actor, async (q, t) => {
    const on = (await getTenant(q, t))?.products;
    const asked = new Set((await pendingProductRequests(q, t)).map((r) => r.product));
    return on ? PRODUCTS.map((k) => ({ key: k, ...PRODUCT_INFO[k], state: on[k] ? "on" as const : asked.has(k) ? "asked" as const : "off" as const })) : undefined;
  }).catch(() => undefined);
  const fee = b.plan ? money(b.plan.fee) : "$0";
  const st = b.standing;
  const declined = st.failedAt ? `The bank declined ${st.amountCents ? money(st.amountCents / 100) : "the payment"} on ${dayMonth(st.failedAt)}.` : "The last payment wasn’t collected.";
  const failed = st.state === "grace" ? { title: "Your last payment didn’t go through.", text: `${declined} Selling continues until ${dayMonth(st.graceEndsAt!)}.` }
    : st.state === "read_only" ? { title: "Your account is read-only.", text: `${declined} Your team can still see and export everything, and nothing has been deleted. Selling starts again as soon as the payment goes through.` }
    : null;
  return (
    <BillingView
      checkout={typeof sp.checkout === "string" ? sp.checkout : null}
      connected={b.connected}
      failed={failed}
      kpis={[
        ["Plan", b.plan?.name ?? "None", `${fee} a month`],
        ["Next invoice", fee, b.trialEndsAt ? `${dayMonth(b.trialEndsAt)}, when the trial ends` : b.periodEnd ? dayMonth(b.periodEnd) : b.renewsOn ? dayMonth(b.renewsOn) : "When you add a card"],
        ["Used this month", num(b.used), `credits · ${money(b.usedMoney)}`],
      ]}
      invoices={b.invoices.map((i) => ({ id: i.id, number: i.number, date: fullDate(i.issuedAt), amount: money(i.amountCents / 100), status: i.status === "paid" ? "Paid" : i.status === "open" ? (b.paymentFailedAt ? "Declined" : "Due") : i.status === "void" ? "Void" : "Unpaid", url: i.url }))}
      noInvoices={b.trialEndsAt ? `Your first one arrives when the trial ends on ${dayMonth(b.trialEndsAt)}.` : "Your first one arrives when your plan renews."}
      seats={{ used: b.seats, limit: b.seatLimit }}
      credits={num(b.credits)}
      days={b.daysLeft !== null ? `About ${num(b.daysLeft)} days at today’s pace` : "Not used yet"}
      card={b.card ? `${b.card.brand} ending ${b.card.last4}` : "None yet"}
      portal={b.hasCustomer}
      products={products}
      aiCap={b.aiCap}
      usage={b.usage.map((u) => ({ op: u.op, label: u.label, count: `${num(u.count)} ${u.count === 1 ? u.unit : u.units}`, credits: num(u.credits), money: money(u.credits * b.unit) }))}
    />
  );
}
