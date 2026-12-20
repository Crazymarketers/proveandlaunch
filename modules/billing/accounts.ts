/**
 * The billing module's own tables: a business's billing account, its invoices and its checkouts.
 * Every function takes the caller's transaction; callers have already passed their permission check.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";

/** A business's billing account (plan, Stripe customer, card state) as billing keeps it. */
export type BillingAccount = {
  tenantId: string; stripeCustomerId: string | null; subscriptionId: string | null; cardBrand: string | null; cardLast4: string | null;
  trialEndsAt: Date | null; planChosenAt: Date | null; paymentFailedAt: Date | null; failedAmountCents: number | null;
  subscriptionStatus: string | null; currentPeriodEnd: Date | null;
};
type Row = { tenant_id: string; stripe_customer_id: string | null; subscription_id: string | null; card_brand: string | null; card_last4: string | null;
  trial_ends_at: Date | null; plan_chosen_at: Date | null; payment_failed_at: Date | null; failed_amount_cents: number | null;
  subscription_status: string | null; current_period_end: Date | null };
const toAccount = (r: Row): BillingAccount => ({ tenantId: r.tenant_id, stripeCustomerId: r.stripe_customer_id, subscriptionId: r.subscription_id,
  cardBrand: r.card_brand, cardLast4: r.card_last4, trialEndsAt: r.trial_ends_at, planChosenAt: r.plan_chosen_at, paymentFailedAt: r.payment_failed_at,
  failedAmountCents: r.failed_amount_cents, subscriptionStatus: r.subscription_status, currentPeriodEnd: r.current_period_end });

/**
 * Creates the business's billing account with its trial end date. Does nothing if it already exists, so a repeated
 * sign-up step can't reset a trial.
 */
export async function openAccount(q: Queryable, tenantId: string, trialEndsAt: Date): Promise<void> {
  await q.query("insert into billing.accounts(tenant_id, trial_ends_at) values ($1, $2) on conflict (tenant_id) do nothing", [tenantId, trialEndsAt]);
}

/** A business made from the console before Phase 2 has no row yet; it reads as a fresh account. */
export async function getAccount(q: Queryable, tenantId: string): Promise<BillingAccount> {
  const r = await q.query<Row>("select * from billing.accounts where tenant_id = $1", [tenantId]);
  return r.rows[0] ? toAccount(r.rows[0]) : { tenantId, stripeCustomerId: null, subscriptionId: null, cardBrand: null, cardLast4: null,
    trialEndsAt: null, planChosenAt: null, paymentFailedAt: null, failedAmountCents: null, subscriptionStatus: null, currentPeriodEnd: null };
}

type AccountPatch = Partial<{ stripeCustomerId: string; subscriptionId: string | null; cardBrand: string; cardLast4: string; planChosenAt: Date;
  paymentFailedAt: Date | null; failedAmountCents: number | null; subscriptionStatus: string | null; currentPeriodEnd: Date | null; subscriptionSyncDue: boolean }>;
const COLS: Record<keyof AccountPatch, string> = { stripeCustomerId: "stripe_customer_id", subscriptionId: "subscription_id", cardBrand: "card_brand",
  cardLast4: "card_last4", planChosenAt: "plan_chosen_at", paymentFailedAt: "payment_failed_at", failedAmountCents: "failed_amount_cents",
  subscriptionStatus: "subscription_status", currentPeriodEnd: "current_period_end", subscriptionSyncDue: "subscription_sync_due" };
/**
 * Updates only the fields given (from Stripe webhooks and checkouts). Column names come from a fixed map, never from
 * input.
 */
export async function updateAccount(q: Queryable, tenantId: string, patch: AccountPatch): Promise<void> {
  const keys = (Object.keys(patch) as (keyof AccountPatch)[]).filter((k) => patch[k] !== undefined);
  if (!keys.length) return;
  await q.query("insert into billing.accounts(tenant_id) values ($1) on conflict (tenant_id) do nothing", [tenantId]);
  // Column names come from the fixed map above, never from input.
  await q.query(`update billing.accounts set ${keys.map((k, i) => `${COLS[k]} = $${i + 2}`).join(", ")}, updated_at = now() where tenant_id = $1`,
    [tenantId, ...keys.map((k) => patch[k])]);
}

/** Platform transaction: businesses whose subscription is waiting to be brought in line with a plan change. */
export async function subscriptionsDue(q: Queryable, max: number): Promise<string[]> {
  return (await q.query<{ tenant_id: string }>("select tenant_id from billing.accounts where subscription_sync_due order by updated_at limit $1", [max])).rows.map((r) => r.tenant_id);
}

/**
 * Finds the business for a Stripe customer id. Webhooks only carry Stripe's ids, so this is how an event finds its
 * business.
 */
export async function tenantForCustomer(q: Queryable, customerId: string): Promise<string | null> {
  return (await q.query<{ tenant_id: string }>("select tenant_id from billing.accounts where stripe_customer_id = $1", [customerId])).rows[0]?.tenant_id ?? null;
}

/** Console only (platform transaction): every business whose payment has failed, for the revenue view. */
export async function paymentProblems(q: Queryable): Promise<{ tenantId: string; failedAt: Date | null; amountCents: number | null; subscriptionStatus: string | null }[]> {
  const r = await q.query<{ tenant_id: string; payment_failed_at: Date | null; failed_amount_cents: number | null; subscription_status: string | null }>(
    "select tenant_id, payment_failed_at, failed_amount_cents, subscription_status from billing.accounts where payment_failed_at is not null or subscription_status = 'unpaid' order by payment_failed_at nulls last");
  return r.rows.map((x) => ({ tenantId: x.tenant_id, failedAt: x.payment_failed_at, amountCents: x.failed_amount_cents, subscriptionStatus: x.subscription_status }));
}

/** Money Stripe actually collected in a period (paid invoices + credit packs), in cents. Platform or tenant transaction. */
export async function collectedCents(q: Queryable, from: Date, to: Date): Promise<{ invoices: number; packs: number }> {
  const r = (await q.query<{ invoices: string; packs: string }>(`select
      (select coalesce(sum(amount_cents), 0) from billing.invoices where status = 'paid' and issued_at >= $1 and issued_at < $2) invoices,
      (select coalesce(sum(amount_cents), 0) from billing.checkout_sessions where kind = 'credits' and fulfilled_at >= $1 and fulfilled_at < $2) packs`, [from, to])).rows[0];
  return { invoices: Number(r.invoices), packs: Number(r.packs) };
}

// ---------- Invoices ----------
/** One platform invoice as the owner's Billing screen shows it. */
export type Invoice = { id: string; number: string; amountCents: number; currency: string; status: string; issuedAt: Date; url: string | null };
/** The business's latest invoices from the platform (newest first). */
export async function listInvoices(q: Queryable, tenantId: string, limit = 24): Promise<Invoice[]> {
  const r = await q.query<{ id: string; number: string | null; amount_cents: number; currency: string; status: string; issued_at: Date; hosted_url: string | null; pdf_url: string | null }>(
    "select * from billing.invoices where tenant_id = $1 and status <> 'draft' order by issued_at desc limit $2", [tenantId, limit]);
  return r.rows.map((x) => ({ id: x.id, number: x.number ?? x.id.slice(-8).toUpperCase(), amountCents: x.amount_cents, currency: x.currency, status: x.status,
    issuedAt: x.issued_at, url: x.pdf_url ?? x.hosted_url }));
}
/** One of the business's invoices, or null if it isn't theirs. */
export async function getInvoice(q: Queryable, tenantId: string, id: string): Promise<Invoice | null> {
  return (await listInvoices(q, tenantId, 500)).find((i) => i.id === id) ?? null;
}
/** Saves an invoice from a Stripe webhook, inserting or updating so a repeated event changes nothing. */
export async function upsertInvoice(q: Queryable, i: { id: string; tenantId: string; number: string | null; amountCents: number; currency: string; status: string; issuedAt: Date; hostedUrl: string | null; pdfUrl: string | null }) {
  await q.query(`insert into billing.invoices(id, tenant_id, number, amount_cents, currency, status, issued_at, hosted_url, pdf_url)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    on conflict (id) do update set number = excluded.number, amount_cents = excluded.amount_cents, status = excluded.status,
      hosted_url = excluded.hosted_url, pdf_url = excluded.pdf_url`,
    [i.id, i.tenantId, i.number, i.amountCents, i.currency, i.status, i.issuedAt, i.hostedUrl, i.pdfUrl]);
}

// ---------- Checkouts ----------
/** Records a checkout the business started, so a returning checkout can be matched to it. Safe to call twice. */
export async function recordCheckout(q: Queryable, c: { id: string; tenantId: string; kind: "card" | "credits"; credits: number | null; amountCents: number | null; createdBy: string }) {
  await q.query("insert into billing.checkout_sessions(id, tenant_id, kind, credits, amount_cents, created_by) values ($1,$2,$3,$4,$5,$6) on conflict (id) do nothing",
    [c.id, c.tenantId, c.kind, c.credits, c.amountCents, c.createdBy]);
}
/** One checkout session the business started, to check a returning checkout belongs to it. */
export async function getCheckout(q: Queryable, id: string) {
  return (await q.query<{ id: string; tenant_id: string; kind: "card" | "credits"; credits: number | null; amount_cents: number | null; status: string; fulfilled_at: Date | null }>(
    "select * from billing.checkout_sessions where id = $1", [id])).rows[0] ?? null;
}
/** Marks a checkout done. Returns false if it was already fulfilled, so callers credit it exactly once. */
export async function markCheckoutFulfilled(q: Queryable, id: string): Promise<boolean> {
  return !!(await q.query("update billing.checkout_sessions set status = 'complete', fulfilled_at = now() where id = $1 and fulfilled_at is null", [id])).rowCount;
}

// ---------- Webhook events ----------
/** Returns false when this Stripe event was handled before. */
export async function claimEvent(q: Queryable, e: { id: string; tenantId: string; type: string }): Promise<boolean> {
  return !!(await q.query("insert into billing.stripe_events(id, tenant_id, type) values ($1,$2,$3) on conflict (id) do nothing", [e.id, e.tenantId, e.type])).rowCount;
}
