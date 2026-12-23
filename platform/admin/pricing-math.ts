/**
 * Margin arithmetic for the price book (pricing review 2026-12-05). Pure functions, no database and no secrets, so the
 * console page (a client component) and the publish command on the server use exactly the same numbers.
 *
 * A credit is worth less to us than its list price: Stripe keeps 2.9% + 30¢ of every payment, plus 0.7% on
 * subscriptions (Stripe Billing), and a plan's included credits are bought in bulk at a discount. So an operation can
 * look profitable at the 10¢ list price and still lose money for an Enterprise business. Every margin here is worked
 * out from what we actually keep per credit on each plan and on the smallest credit pack.
 */

/** Stripe's card fee: 2.9% + 30¢ per payment. */
export const STRIPE_PERCENT = 0.029;
/** Stripe's fixed fee per card payment, in cents. */
export const STRIPE_FIXED_CENTS = 30;
/** Stripe Billing's fee on subscription invoices. */
export const STRIPE_BILLING_PERCENT = 0.007;
/** The smallest credit pack a business can buy (the worst case for a pack: the fixed fee weighs most). */
export const SMALLEST_PACK = 1000;
/** Below this margin an operation is shown amber in the console. Below 0 it is a loss and publishing asks for consent. */
export const THIN_MARGIN = 0.3;

/** A plan as the margin check needs it: monthly fee and included credits. */
export type PlanForMargin = { key: string; name: string; fee: number; credits: number };
/** An operation as the margin check needs it: credits charged and our cost in dollars. */
export type OpForMargin = { key: string; name: string; credits: number; cost: number };
/** One way a business gets credits, and what one credit nets us after Stripe, in dollars. */
export type CreditSource = { key: string; name: string; net: number };

/** What one credit nets us, in dollars, when `credits` are bought for `feeDollars` in one payment. */
export function netPerCredit(feeDollars: number, credits: number, subscription: boolean): number {
  if (credits <= 0 || feeDollars <= 0) return 0;
  const cents = feeDollars * 100;
  const kept = cents - cents * STRIPE_PERCENT - STRIPE_FIXED_CENTS - (subscription ? cents * STRIPE_BILLING_PERCENT : 0);
  return Math.max(0, kept) / credits / 100;
}

/** Every way a business pays for credits: the smallest pack at the list price, then each plan's included credits. */
export function creditSources(unit: number, plans: PlanForMargin[]): CreditSource[] {
  return [
    { key: "pack", name: `Credit pack (${SMALLEST_PACK.toLocaleString("en-US")})`, net: netPerCredit(unit * SMALLEST_PACK, SMALLEST_PACK, false) },
    ...plans.map((p) => ({ key: p.key, name: p.name, net: netPerCredit(p.fee, p.credits, true) })),
  ];
}

/** Margin of one operation for one credit source: 1 = all profit, 0 = break even, below 0 = a loss. Null when free. */
export function margin(op: Pick<OpForMargin, "credits" | "cost">, source: Pick<CreditSource, "net">): number | null {
  const earned = op.credits * source.net;
  if (earned <= 0) return null;
  return (earned - op.cost) / earned;
}

/**
 * An operation that loses money for one way of buying credits, so the console can refuse a price book that runs at a
 * loss.
 */
export type Loss = { op: string; opName: string; source: string; sourceName: string; margin: number };

/** Every operation and credit source that would lose money (margin below 0), worst first. */
export function losses(unit: number, plans: PlanForMargin[], ops: OpForMargin[]): Loss[] {
  const out: Loss[] = [];
  for (const s of creditSources(unit, plans)) for (const o of ops) {
    const m = margin(o, s);
    if (m != null && m < 0) out.push({ op: o.key, opName: o.name, source: s.key, sourceName: s.name, margin: m });
  }
  return out.sort((a, b) => a.margin - b.margin);
}

/** "Phone lookup on Enterprise (−12%)" for messages and the audit log. */
export const describeLoss = (l: Loss) => `${l.opName} on ${l.sourceName} (${Math.round(l.margin * 100)}%)`;

/**
 * One provider in a lookup waterfall: how often it is asked, how often it charges, and its expected and worst-case
 * cost.
 */
export type WaterfallStep = { provider: string; item: string; label: string; asked: number; charged: number; expected: number; worst: number };

/**
 * Cost of one waterfall (ask providers in order until one has the answer), in cents. Per lookup = sum over steps of
 * (share asked) × (share charged) × (unit cost). Per success divides by the share of lookups that end with an answer
 * we can bill: that is what the business's credits must cover.
 */
export function waterfallCost(steps: WaterfallStep[], successRate: number): { perLookup: { expected: number; worst: number }; perSuccess: { expected: number; worst: number } } {
  const sum = (k: "expected" | "worst") => steps.reduce((a, s) => a + s.asked * s.charged * s[k], 0);
  const expected = sum("expected"), worst = sum("worst");
  const rate = successRate > 0 ? successRate : 1;
  return { perLookup: { expected, worst }, perSuccess: { expected: expected / rate, worst: worst / rate } };
}
