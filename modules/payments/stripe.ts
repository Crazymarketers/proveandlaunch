import "server-only";
import Stripe from "stripe";

/**
 * The one adapter for a business's OWN Stripe account (Stripe Connect). Every call is made with the platform's key
 * (STRIPE_SECRET_KEY, server only) on behalf of the connected account (the Stripe-Account header), so no business
 * key is ever collected or stored. Test mode only until go-live, like the platform's billing adapter.
 */

type Opts = { stripeAccount: string; idempotencyKey?: string };
type Acct = { id: string; charges_enabled: boolean; details_submitted: boolean; livemode?: boolean;
  business_profile?: { name?: string | null } | null; settings?: { dashboard?: { display_name?: string | null } | null } | null;
  requirements?: { currently_due?: string[] | null; past_due?: string[] | null } | null };
/** The parts of a Stripe invoice this module reads. */
export type ConnectInvoice = { id: string; number: string | null; status: string | null; hosted_invoice_url?: string | null; invoice_pdf?: string | null;
  amount_due: number; currency: string; metadata?: Stripe.Metadata | null };

/** The parts of Stripe this module uses, so tests can pass a stand-in. */
export type ConnectLike = {
  accounts: {
    create(p: Stripe.AccountCreateParams, o?: { idempotencyKey?: string }): Promise<Acct>;
    retrieve(id: string): Promise<Acct>;
  };
  accountLinks: { create(p: Stripe.AccountLinkCreateParams): Promise<{ url: string }> };
  products: { create(p: Stripe.ProductCreateParams, o: Opts): Promise<{ id: string; default_price?: string | { id: string } | null }> };
  customers: { create(p: Stripe.CustomerCreateParams, o: Opts): Promise<{ id: string }> };
  invoices: {
    create(p: Stripe.InvoiceCreateParams, o: Opts): Promise<ConnectInvoice>;
    finalizeInvoice(id: string, p: Stripe.InvoiceFinalizeInvoiceParams, o: Opts): Promise<ConnectInvoice>;
    sendInvoice(id: string, p: Stripe.InvoiceSendInvoiceParams, o: Opts): Promise<ConnectInvoice>;
    voidInvoice(id: string, p: Stripe.InvoiceVoidInvoiceParams, o: Opts): Promise<ConnectInvoice>;
  };
  invoiceItems: { create(p: Stripe.InvoiceItemCreateParams, o: Opts): Promise<{ id: string }> };
};

/** Stripe didn't answer or refused the request. Nothing the customer can see changed. */
export class PaymentsDown extends Error {
  constructor(public detail: string) { super("Payments aren’t responding right now. Nothing was sent. Try again in a few minutes."); this.name = "PaymentsDown"; }
}

let override: ConnectLike | null | undefined;
let real: Stripe | null = null;
/** Tests only: a stand-in client, or null for "not set up". Pass undefined to go back to the real one. */
export function setConnectClient(c: ConnectLike | null | undefined) { override = c; }

/**
 * The Stripe Connect client for businesses' own accounts, or null when not set up. Separate from platform billing so
 * the two never mix.
 */
export function connect(): ConnectLike | null {
  if (override !== undefined) return override ? guarded(override) : null;
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return null;
  if (!key.startsWith("sk_test_") && !key.startsWith("rk_test_")) throw new Error("STRIPE_SECRET_KEY must be a test-mode key (sk_test_…)");
  real ??= new Stripe(key, { maxNetworkRetries: 2, timeout: 15_000, appInfo: { name: "ProveAndLaunch" } });
  return guarded(real as unknown as ConnectLike);
}

/** Card declines and the customer's own mistakes pass through; Stripe failing becomes PaymentsDown, with keys scrubbed. */
function guarded<T extends object>(target: T): T {
  return new Proxy(target, {
    get(t, prop, recv) {
      const v = Reflect.get(t, prop, recv);
      if (typeof v === "function") {
        return (...args: unknown[]) => {
          const fail = (e: unknown): never => {
            const type = (e as { type?: unknown })?.type;
            if (typeof type === "string" && type.startsWith("Stripe") && type !== "StripeCardError" && type !== "StripeInvalidRequestError") {
              const detail = `${type}: ${(e as Error).message}`.replace(/(sk|rk|pk)_(test|live)_[A-Za-z0-9]+/g, "[key]").slice(0, 300);
              console.error(JSON.stringify({ level: "error", msg: "stripe connect call failed", call: String(prop).slice(0, 40), error: detail }));
              throw new PaymentsDown(detail);
            }
            throw e;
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

/** Connect webhooks come from a separate endpoint in Stripe with its own signing secret. */
export async function verifyConnectWebhook(body: string, signature: string | null): Promise<Stripe.Event> {
  const secret = process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
  if (!secret || !signature) throw new Error("Webhook signature missing or not configured");
  return Stripe.webhooks.constructEventAsync(body, signature, secret);
}

/** A business's connected Stripe account, as this module reads it. */
export type { Acct as ConnectAccount };
