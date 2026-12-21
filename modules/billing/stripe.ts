/**
 * The one adapter for Stripe (test mode until go-live). The key comes from STRIPE_SECRET_KEY on the server
 * and never reaches a browser. With no key, billing says "not connected" and nothing is charged or faked.
 */
import "server-only";
import Stripe from "stripe";
import type { Queryable } from "@/shared/db/client";
import { SYSTEM_USER_ID, withAnonymous, withPlatform, withSystem } from "@/shared/db/tenant";
import { openSystemIncident } from "@/modules/admin/alerts";
import { getTenant } from "@/modules/identity/directory";
import { priceBook } from "@/modules/admin/price-book";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { appUrl } from "@/shared/config";
import * as A from "./accounts";
import * as Ledger from "./ledger";

/** The parts of the Stripe client ProveAndLaunch uses, so tests can pass a stand-in. */
export type StripeLike = {
  customers: { create(p: Stripe.CustomerCreateParams): Promise<{ id: string }>; update(id: string, p: Stripe.CustomerUpdateParams): Promise<unknown> };
  checkout: { sessions: {
    create(p: Stripe.Checkout.SessionCreateParams): Promise<{ id: string; url: string | null }>;
    retrieve(id: string, p?: Stripe.Checkout.SessionRetrieveParams): Promise<Stripe.Checkout.Session>;
  } };
  setupIntents: { retrieve(id: string, p?: Stripe.SetupIntentRetrieveParams): Promise<Stripe.SetupIntent> };
  prices: { list(p: Stripe.PriceListParams): Promise<{ data: { id: string }[] }>; create(p: Stripe.PriceCreateParams): Promise<{ id: string }> };
  subscriptions: {
    create(p: Stripe.SubscriptionCreateParams): Promise<{ id: string }>;
    retrieve(id: string): Promise<Stripe.Subscription>;
    update(id: string, p: Stripe.SubscriptionUpdateParams): Promise<unknown>;
  };
  paymentMethods: { retrieve(id: string): Promise<Stripe.PaymentMethod> };
  invoices: {
    list(p: Stripe.InvoiceListParams): Promise<{ data: { id?: string; status: Stripe.Invoice.Status | null }[] }>;
    pay(id: string, p?: Stripe.InvoicePayParams): Promise<{ id?: string; status: Stripe.Invoice.Status | null }>;
  };
  billingPortal: {
    sessions: { create(p: Stripe.BillingPortal.SessionCreateParams): Promise<{ id: string; url: string }> };
    configurations: {
      list(p: Stripe.BillingPortal.ConfigurationListParams): Promise<{ data: { id: string; active: boolean; metadata: Stripe.Metadata | null }[] }>;
      create(p: Stripe.BillingPortal.ConfigurationCreateParams): Promise<{ id: string }>;
    };
  };
};

let override: StripeLike | null | undefined;
let real: Stripe | null = null;
let guardedReal: StripeLike | null = null;
const guardedOverride = new WeakMap<object, StripeLike>();
/** Tests only: use a stand-in client (or null for "not connected"). Pass undefined to go back to the real one. */
export function setStripeClient(c: StripeLike | null | undefined) { override = c; }

/**
 * The platform's Stripe client, or null when Stripe isn't connected. Refuses live keys until go-live, so this build
 * can never take real money by mistake.
 */
export function stripe(): StripeLike | null {
  if (override !== undefined) {
    if (!override) return null;
    if (!guardedOverride.has(override)) guardedOverride.set(override, guarded(override));
    return guardedOverride.get(override)!;
  }
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return null;
  // Live keys are refused until go-live (docs/integration-rulebook.md); this build is test mode only.
  if (!key.startsWith("sk_test_") && !key.startsWith("rk_test_")) throw new Error("STRIPE_SECRET_KEY must be a test-mode key (sk_test_…)");
  // The SDK retries network errors and 409/429/5xx twice with backoff and gives each request 15 s (Rulebook 4).
  return (guardedReal ??= guarded((real ??= new Stripe(key, { maxNetworkRetries: 2, timeout: 15_000, appInfo: { name: "ProveAndLaunch" } })) as unknown as StripeLike));
}

/**
 * Stripe didn't answer, refused our key, or refused the request after the SDK's own retries. Callers show the owner a
 * plain message ("nothing was charged"); the super admin already has an incident. A declined card is not this.
 */
export class PaymentsUnavailable extends Error {
  constructor(public cause_: string) { super("Payments aren’t responding right now. Nothing was charged. Try again in a few minutes."); this.name = "PaymentsUnavailable"; }
}

/** Whether a thrown error is Stripe failing (or refusing our key), as opposed to a card being declined. */
function stripeFailure(e: unknown): { auth: boolean; message: string } | null {
  if (!(e instanceof Error)) return null;
  const type = (e as { type?: unknown }).type;
  if (typeof type !== "string" || !type.startsWith("Stripe") || type === "StripeCardError") return null;
  return { auth: type === "StripeAuthenticationError" || type === "StripePermissionError", message: `${type}: ${e.message}`.replace(/(sk|rk|pk)_(test|live)_[A-Za-z0-9]+/g, "[key]").slice(0, 300) };
}

/** Opens one incident for the super admin while Stripe is failing (Rulebook 4: alert on failure). Never blocks the caller. */
export async function reportPaymentsFailure(what: string, auth = false): Promise<void> {
  try {
    await withPlatform({ userId: SYSTEM_USER_ID }, (q) => openSystemIncident(q, { title: auth ? "Stripe rejected our key" : "Stripe is failing", affected: ["Payments"],
      summary: `${what}. Owners are told nothing was charged and to try again; plan changes still apply and the subscription catches up on the next scheduled run.` }));
  } catch (err) { console.error(JSON.stringify({ level: "error", msg: "couldn't open the payments incident", error: (err as Error).message.slice(0, 200) })); }
}

/** Wraps every Stripe call: a Stripe failure becomes PaymentsUnavailable and alerts the super admin; card declines pass through. */
function guarded<T extends object>(target: T): T {
  return new Proxy(target, {
    get(t, prop, recv) {
      const v = Reflect.get(t, prop, recv);
      if (typeof v === "function") {
        return (...args: unknown[]) => {
          const fail = async (e: unknown): Promise<never> => {
            const f = stripeFailure(e);
            if (!f) throw e;
            console.error(JSON.stringify({ level: "error", msg: "stripe call failed", call: String(prop).slice(0, 40), error: f.message }));
            await reportPaymentsFailure(`Last error: ${f.message}`, f.auth);
            throw new PaymentsUnavailable(f.message);
          };
          try {
            const r = (v as (...a: unknown[]) => unknown).apply(t, args);
            return r instanceof Promise ? r.catch(fail) : r;
          } catch (e) { return fail(e); }
        };
      }
      return v && typeof v === "object" ? guarded(v as object) : v;
    },
  });
}
/** True when the platform's Stripe key is set. */
export const stripeConnected = () => !!stripe();

async function customerFor(q: Queryable, s: StripeLike, tenantId: string, who: { business: string; email: string }): Promise<string> {
  const acct = await A.getAccount(q, tenantId);
  if (acct.stripeCustomerId) return acct.stripeCustomerId;
  const c = await s.customers.create({ name: who.business, email: who.email, metadata: { tenant_id: tenantId } });
  await A.updateAccount(q, tenantId, { stripeCustomerId: c.id });
  return c.id;
}

/** Card form on Stripe's page (setup mode): ProveAndLaunch never sees the number. */
export async function startCardCheckout(q: Queryable, tenantId: string, userId: string, who: { business: string; email: string }): Promise<string> {
  const s = stripe();
  if (!s) throw new NotConnected();
  const customer = await customerFor(q, s, tenantId, who);
  const session = await s.checkout.sessions.create({
    mode: "setup", customer, currency: "usd",
    success_url: `${appUrl()}/app/billing?checkout={CHECKOUT_SESSION_ID}`, cancel_url: `${appUrl()}/app/billing`,
    metadata: { tenant_id: tenantId, kind: "card" },
  });
  await A.recordCheckout(q, { id: session.id, tenantId, kind: "card", credits: null, amountCents: null, createdBy: userId });
  return session.url!;
}

/**
 * Starts a Stripe Checkout for a credit pack and records the session, so the return page and the webhook can match
 * it to this business and amount.
 */
export async function startCreditCheckout(q: Queryable, tenantId: string, userId: string, who: { business: string; email: string }, credits: number, amountCents: number): Promise<string> {
  const s = stripe();
  if (!s) throw new NotConnected();
  const customer = await customerFor(q, s, tenantId, who);
  const price = await priceFor(s, `proveandlaunch_pack_${credits}_${amountCents}`, {
    currency: "usd", unit_amount: amountCents,
    product_data: { name: `${credits.toLocaleString("en-US")} Prove and Launch credits`, metadata: { kind: "credit_pack", credits: String(credits) } },
  });
  const session = await s.checkout.sessions.create({
    mode: "payment", customer,
    line_items: [{ quantity: 1, price }],
    success_url: `${appUrl()}/app/billing/credits?checkout={CHECKOUT_SESSION_ID}`, cancel_url: `${appUrl()}/app/billing/credits`,
    metadata: { tenant_id: tenantId, kind: "credits", credits: String(credits) },
    payment_intent_data: { metadata: { tenant_id: tenantId, kind: "credits" } },
  });
  await A.recordCheckout(q, { id: session.id, tenantId, kind: "credits", credits, amountCents, createdBy: userId });
  return session.url!;
}

/** One Stripe Price per lookup key, made the first time it's needed, so plans and packs show as products in Stripe. */
async function priceFor(s: StripeLike, lookup: string, create: Omit<Stripe.PriceCreateParams, "lookup_key">): Promise<string> {
  return (await s.prices.list({ lookup_keys: [lookup], limit: 1 })).data[0]?.id ?? (await s.prices.create({ ...create, lookup_key: lookup })).id;
}

// ---------- Customer portal ----------

let portalConfig: string | null = null;
/** Tests only: forget the cached portal configuration. */
export function resetPortalConfigForTests() { portalConfig = null; }

/**
 * The portal lets an owner update the card, see and download invoices and edit billing details. Plan changes and
 * cancelling stay in ProveAndLaunch (seats and credits depend on them), so those portal features are off.
 * The configuration is made once in Stripe and found again by its metadata.
 */
async function portalConfiguration(s: StripeLike): Promise<string> {
  if (portalConfig) return portalConfig;
  const found = (await s.billingPortal.configurations.list({ active: true, limit: 100 })).data.find((c) => c.metadata?.app === "proveandlaunch" && c.metadata?.v === "1");
  portalConfig = found?.id ?? (await s.billingPortal.configurations.create({
    business_profile: { headline: "Manage your Prove and Launch billing" },
    features: {
      payment_method_update: { enabled: true },
      invoice_history: { enabled: true },
      customer_update: { enabled: true, allowed_updates: ["email", "address", "tax_id", "name"] },
      subscription_cancel: { enabled: false },
      subscription_update: { enabled: false },
    },
    default_return_url: `${appUrl()}/app/billing`,
    metadata: { app: "proveandlaunch", v: "1" },
  })).id;
  return portalConfig;
}

/** A one-time link to Stripe's customer portal for this business. Needs a Stripe customer (made on first checkout). */
export async function startPortal(q: Queryable, tenantId: string, who: { business: string; email: string }): Promise<string> {
  const s = stripe();
  if (!s) throw new NotConnected();
  const customer = await customerFor(q, s, tenantId, who);
  const session = await s.billingPortal.sessions.create({ customer, configuration: await portalConfiguration(s), return_url: `${appUrl()}/app/billing?portal=1` });
  return session.url;
}

/** Thrown when Stripe isn't connected, so screens can say payments aren't set up yet. */
export class NotConnected extends Error { constructor() { super("Payments aren’t connected yet"); } }

/**
 * What a finished checkout added (credits or a saved card). `fresh` is false when it was already fulfilled, so the
 * webhook and the return page never add credits twice.
 */
export type Fulfilled = { kind: "credits"; credits: number; fresh: boolean } | { kind: "card"; last4: string; fresh: boolean } | null;

/**
 * Applies a finished Checkout Session once, whether the return page or the webhook reports it first.
 * Trusts only what Stripe returns for the session id, and only for the business that started it.
 */
export async function fulfillCheckout(q: Queryable, tenantId: string, sessionId: string): Promise<Fulfilled> {
  const s = stripe();
  if (!s) throw new NotConnected();
  const local = await A.getCheckout(q, sessionId);
  if (!local || local.tenant_id !== tenantId) return null;
  const cs = await s.checkout.sessions.retrieve(sessionId);
  if (cs.metadata?.tenant_id !== tenantId) return null;

  if (local.kind === "credits") {
    if (cs.payment_status !== "paid" || cs.amount_total !== local.amount_cents) return null;
    const fresh = await A.markCheckoutFulfilled(q, sessionId);
    if (fresh) {
      await Ledger.addPurchase(q, { tenantId, credits: local.credits!, ref: sessionId, reason: "Credits bought", actorUserId: null });
      await audit(q, { action: "credits.purchased", targetType: "checkout", targetId: sessionId,
        metadata: { field: "Credits", before: "—", after: `+${local.credits}`, label: `Bought ${local.credits!.toLocaleString("en-US")} credits` } });
      await publish(q, { type: "credits.purchased", tenantId, payload: { businessId: tenantId, credits: local.credits!, amountCents: local.amount_cents ?? 0 } });
    }
    return { kind: "credits", credits: local.credits!, fresh };
  }

  if (cs.status !== "complete" || !cs.setup_intent) return null;
  const si = await s.setupIntents.retrieve(typeof cs.setup_intent === "string" ? cs.setup_intent : cs.setup_intent.id, { expand: ["payment_method"] });
  const pm = si.payment_method && typeof si.payment_method !== "string" ? si.payment_method : null;
  if (!pm?.card) return null;
  const fresh = await A.markCheckoutFulfilled(q, sessionId);
  if (fresh) {
    const customer = typeof cs.customer === "string" ? cs.customer : cs.customer?.id;
    if (customer) await s.customers.update(customer, { invoice_settings: { default_payment_method: pm.id } });
    await A.updateAccount(q, tenantId, { cardBrand: pm.card.brand, cardLast4: pm.card.last4 });
    await audit(q, { action: "billing.card_updated", targetType: "checkout", targetId: sessionId,
      metadata: { field: "Card", before: "—", after: `Ending ${pm.card.last4}`, label: "Card updated" } });
    await publish(q, { type: "billing.card_updated", tenantId, payload: { businessId: tenantId, last4: pm.card.last4 } });
    await syncSubscriptionOrLater(q, tenantId);
    if (customer) await retryOverdue(q, s, tenantId, customer, pm.id);
  }
  return { kind: "card", last4: pm.card.last4, fresh };
}

/**
 * After a new card, try the overdue invoices on it straight away instead of waiting for Stripe's next retry, so a
 * read-only account opens again as soon as the money is collected. A second decline leaves things as they were.
 */
async function retryOverdue(q: Queryable, s: StripeLike, tenantId: string, customer: string, paymentMethod: string): Promise<void> {
  if (!(await A.getAccount(q, tenantId)).paymentFailedAt) return;
  const open = (await s.invoices.list({ customer, status: "open", limit: 10 })).data;
  let allPaid = open.length > 0;
  for (const inv of open) {
    if (!inv.id) continue;
    try {
      const paid = await s.invoices.pay(inv.id, { payment_method: paymentMethod });
      if (paid.status !== "paid") allPaid = false;
    } catch {
      allPaid = false; // Declined again: the invoice.payment_failed webhook records it; the grace clock doesn't restart.
    }
  }
  if (allPaid) await recovered(q, tenantId, "New card charged");
}

/** The overdue payment came in: the account opens again. Audited once per recovery. */
async function recovered(q: Queryable, tenantId: string, how: string): Promise<void> {
  const acct = await A.getAccount(q, tenantId);
  if (!acct.paymentFailedAt) return;
  await A.updateAccount(q, tenantId, { paymentFailedAt: null, failedAmountCents: null });
  await audit(q, { action: "billing.payment_recovered", targetType: "business", targetId: tenantId,
    metadata: { field: "Payment", before: "Overdue", after: "Paid", label: `Overdue payment collected · ${how}` } });
}

async function currentPlan(q: Queryable, tenantId: string) {
  const key = (await getTenant(q, tenantId))?.planKey;
  const p = (await priceBook(q)).plans.find((x) => x.key === key);
  return p ? { key: p.key, name: p.name, version: p.version, cents: Math.round(p.fee * 100), seats: p.seats, credits: p.credits } : null;
}

/**
 * Keeps the monthly subscription on the business's current plan, once there's a card to charge.
 * A plan change starts with the next invoice (no proration), as the design says.
 */
export async function syncSubscription(q: Queryable, tenantId: string): Promise<void> {
  const s = stripe();
  if (!s) return;
  await A.updateAccount(q, tenantId, { subscriptionSyncDue: false });
  const acct = await A.getAccount(q, tenantId);
  const plan = await currentPlan(q, tenantId);
  if (!acct.stripeCustomerId || !acct.cardLast4 || !plan) return;
  const lookup = `proveandlaunch_${plan.key}_v${plan.version}_${plan.cents}`;
  const price = await priceFor(s, lookup, { currency: "usd", unit_amount: plan.cents, recurring: { interval: "month" },
    product_data: { name: `Prove and Launch ${plan.name}`, metadata: { kind: "plan", plan: plan.key, seats: String(plan.seats), credits: String(plan.credits) } } });
  if (acct.subscriptionId) {
    const sub = await s.subscriptions.retrieve(acct.subscriptionId);
    const item = sub.items.data[0];
    if (item?.price.id === price) return;
    await s.subscriptions.update(acct.subscriptionId, { items: [{ id: item?.id, price }], proration_behavior: "none", metadata: { tenant_id: tenantId } });
    return;
  }
  const trialEnd = acct.trialEndsAt && acct.trialEndsAt.getTime() > Date.now() + 60_000 ? Math.floor(acct.trialEndsAt.getTime() / 1000) : undefined;
  const sub = await s.subscriptions.create({ customer: acct.stripeCustomerId, items: [{ price }], trial_end: trialEnd, metadata: { tenant_id: tenantId } });
  await A.updateAccount(q, tenantId, { subscriptionId: sub.id });
}

/**
 * Keeps the subscription in step without letting a Stripe outage undo the owner's change: on failure the account is
 * marked and retried by the scheduler (retryDueSubscriptions). Returns whether Stripe is up to date.
 */
export async function syncSubscriptionOrLater(q: Queryable, tenantId: string): Promise<boolean> {
  try { await syncSubscription(q, tenantId); return true; }
  catch (e) {
    if (!(e instanceof PaymentsUnavailable)) throw e;
    await A.updateAccount(q, tenantId, { subscriptionSyncDue: true });
    return false;
  }
}

/** Scheduled: subscriptions a Stripe outage left behind a plan change. One business at a time, each in its own transaction. */
export async function retryDueSubscriptions(max = 20): Promise<{ synced: number; failed: number }> {
  if (!stripe()) return { synced: 0, failed: 0 };
  const due = await withPlatform({ userId: SYSTEM_USER_ID }, (q) => A.subscriptionsDue(q, max));
  let synced = 0, failed = 0;
  for (const tenantId of due) {
    const ok = await withSystem(tenantId, (q) => syncSubscriptionOrLater(q, tenantId)).catch(() => false);
    if (ok) synced++; else failed++;
  }
  return { synced, failed };
}

// ---------- Webhook ----------

/** Verifies the signature against STRIPE_WEBHOOK_SECRET. Throws on anything that isn't from Stripe. */
export async function verifyWebhook(body: string, signature: string | null): Promise<Stripe.Event> {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret || !signature) throw new Error("Webhook signature missing or not configured");
  // The async check uses Web Crypto, which works on Node and on Cloudflare Workers.
  return Stripe.webhooks.constructEventAsync(body, signature, secret);
}

async function tenantOf(q: Queryable, obj: { object?: string; id?: string; metadata?: Stripe.Metadata | null; customer?: string | Stripe.Customer | Stripe.DeletedCustomer | null }): Promise<string | null> {
  const fromMeta = obj.metadata?.tenant_id;
  // A customer.* event's object is the customer itself.
  const customer = obj.object === "customer" ? obj.id : typeof obj.customer === "string" ? obj.customer : obj.customer?.id;
  const fromCustomer = customer ? (await q.query<{ t: string | null }>("select billing.tenant_for_customer($1) t", [customer])).rows[0].t : null;
  // When both are present they must agree; a session can't credit another business.
  if (fromMeta && fromCustomer && fromMeta !== fromCustomer) return null;
  return fromCustomer ?? (fromMeta && /^[0-9a-f-]{36}$/.test(fromMeta) ? fromMeta : null);
}

const STATUSES = new Set(["incomplete", "incomplete_expired", "trialing", "active", "past_due", "canceled", "unpaid", "paused"]);
const STATUS_LABEL: Record<string, string> = { incomplete: "Incomplete", incomplete_expired: "Expired", trialing: "Trial", active: "Active", past_due: "Past due",
  canceled: "Ended", unpaid: "Unpaid", paused: "Paused" };
/** Newer Stripe API versions keep the billing period on the subscription item; older ones on the subscription. */
function periodEndOf(sub: Stripe.Subscription): Date | null {
  const legacy = (sub as unknown as { current_period_end?: number }).current_period_end;
  const item = (sub.items?.data?.[0] as unknown as { current_period_end?: number } | undefined)?.current_period_end;
  const t = item ?? legacy;
  return typeof t === "number" ? new Date(t * 1000) : null;
}

const INVOICE_STATUS: Record<string, string> = { draft: "draft", open: "open", paid: "paid", void: "void", uncollectible: "uncollectible" };

/** Handles one verified Stripe event, once. Returns what happened, for the route's log line. */
export async function handleStripeEvent(e: Stripe.Event): Promise<string> {
  // A business's own Stripe account (Connect) is never platform billing, even if its events reach this endpoint.
  if (e.account) return "ignored: connected account";
  const obj = e.data.object as unknown as { object?: string; id?: string; metadata?: Stripe.Metadata | null; customer?: string | null };
  const tenantId = await withAnonymous((q) => tenantOf(q, obj));
  if (!tenantId) return "ignored: no business";
  return withSystem(tenantId, async (q) => {
    if (!(await A.claimEvent(q, { id: e.id, tenantId, type: e.type }))) return "duplicate";
    switch (e.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        const r = await fulfillCheckout(q, tenantId, e.data.object.id);
        return r ? `fulfilled ${r.kind}` : "not fulfilled";
      }
      case "invoice.finalized":
      case "invoice.paid":
      case "invoice.payment_failed":
      case "invoice.updated":
      case "invoice.voided": {
        const inv = e.data.object;
        const failed = e.type === "invoice.payment_failed";
        await A.upsertInvoice(q, {
          id: inv.id!, tenantId, number: inv.number ?? null, amountCents: inv.amount_due, currency: inv.currency,
          status: failed ? "declined" : INVOICE_STATUS[inv.status ?? "open"] ?? "open", issuedAt: new Date((inv.status_transitions?.finalized_at ?? inv.created) * 1000),
          hostedUrl: inv.hosted_invoice_url ?? null, pdfUrl: inv.invoice_pdf ?? null,
        });
        if (failed) {
          // Stripe retries a declined invoice several times; the grace period counts from the first decline, not the latest.
          const prior = (await A.getAccount(q, tenantId)).paymentFailedAt;
          await A.updateAccount(q, tenantId, { paymentFailedAt: prior ?? new Date(), failedAmountCents: inv.amount_due });
          await audit(q, { action: "billing.payment_failed", targetType: "invoice", targetId: inv.id!,
            metadata: { field: "Payment", before: "—", after: "Declined", label: `Payment of $${(inv.amount_due / 100).toFixed(2)} declined` } });
          await publish(q, { type: "billing.payment_failed", tenantId, payload: { businessId: tenantId, amountCents: inv.amount_due } });
        }
        if (e.type === "invoice.paid") {
          await recovered(q, tenantId, `Invoice ${inv.number ?? inv.id} paid`);
          // The receipt email goes out from the event (receipts.ts), after this transaction commits.
          if ((inv.amount_paid ?? 0) > 0) await publish(q, { type: "billing.invoice_paid", tenantId, payload: {
            businessId: tenantId, invoiceId: inv.id!, number: inv.number ?? null, amountCents: inv.amount_paid, currency: inv.currency,
            paidAt: new Date((inv.status_transitions?.paid_at ?? Math.floor(Date.now() / 1000)) * 1000).toISOString(), hostedUrl: inv.hosted_invoice_url ?? null } });
        }
        return `invoice ${e.type.split(".")[1]}`;
      }
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted": {
        const sub = e.data.object;
        const acct = await A.getAccount(q, tenantId);
        // Only the business's current subscription moves its state; an old one's late events are ignored.
        if (acct.subscriptionId && acct.subscriptionId !== sub.id && e.type !== "customer.subscription.created") return "ignored: other subscription";
        const ended = e.type === "customer.subscription.deleted";
        const periodEnd = periodEndOf(sub);
        await A.updateAccount(q, tenantId, {
          subscriptionId: ended ? null : sub.id, subscriptionStatus: STATUSES.has(sub.status) ? sub.status : null,
          currentPeriodEnd: ended ? null : periodEnd,
        });
        if (acct.subscriptionStatus !== sub.status) {
          await audit(q, { action: "billing.subscription_changed", targetType: "subscription", targetId: sub.id,
            metadata: { field: "Subscription", before: STATUS_LABEL[acct.subscriptionStatus ?? ""] ?? "—", after: STATUS_LABEL[sub.status] ?? sub.status, label: `Subscription ${STATUS_LABEL[sub.status]?.toLowerCase() ?? sub.status}` } });
          await publish(q, { type: "billing.subscription_changed", tenantId, payload: { businessId: tenantId, status: sub.status } });
        }
        return ended ? "subscription ended" : `subscription ${sub.status}`;
      }
      case "customer.updated": {
        // A card added in the customer portal becomes the default; keep the brand and last four for the billing page.
        const cus = e.data.object;
        const pmId = typeof cus.invoice_settings?.default_payment_method === "string" ? cus.invoice_settings.default_payment_method : cus.invoice_settings?.default_payment_method?.id;
        if (!pmId) return "ignored: no card";
        const s = stripe();
        if (!s) return "ignored: not connected";
        const pm = await s.paymentMethods.retrieve(pmId);
        if (!pm.card) return "ignored: not a card";
        const acct = await A.getAccount(q, tenantId);
        if (acct.cardLast4 === pm.card.last4 && acct.cardBrand === pm.card.brand) return "card unchanged";
        await A.updateAccount(q, tenantId, { cardBrand: pm.card.brand, cardLast4: pm.card.last4 });
        await retryOverdue(q, s, tenantId, cus.id, pm.id);
        await audit(q, { action: "billing.card_updated", targetType: "customer", targetId: cus.id,
          metadata: { field: "Card", before: acct.cardLast4 ? `Ending ${acct.cardLast4}` : "—", after: `Ending ${pm.card.last4}`, label: "Card updated" } });
        await publish(q, { type: "billing.card_updated", tenantId, payload: { businessId: tenantId, last4: pm.card.last4 } });
        return "card updated";
      }
      default:
        return "ignored: type";
    }
  });
}
