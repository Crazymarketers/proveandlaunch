/**
 * The payment partners that take wallet top-ups in local money (BetaSMS spec: card, bank transfer, USSD, QR and mobile
 * money): Paystack and Flutterwave, each through its own hosted checkout page. We send the person to the partner's page
 * and never see a card number, CVV, bank PIN or one-time code; the spec's "enter card details" screens are the
 * partner's, not ours. This is the only file that talks to either partner, like stripe.ts is for Stripe.
 *
 * Keys are Worker secrets (PAYSTACK_SECRET_KEY, FLUTTERWAVE_SECRET_KEY, FLUTTERWAVE_WEBHOOK_HASH), never in the database
 * or a browser. Until go-live only test keys are accepted, so this build can't take real money by mistake. With no key
 * the partner is "not connected" and nothing is faked; tests pass a stand-in with setTopupGateways.
 */
import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";

/** Which partner took the payment. */
export type GatewayKey = "paystack" | "flutterwave";
/** All partners in the order the page offers them. */
export const GATEWAYS: readonly GatewayKey[] = ["paystack", "flutterwave"];
/** What the business sees: the partner's own brand is fine to show, as the person is sent to its page anyway. */
export const GATEWAY_LABEL: Record<GatewayKey, string> = { paystack: "Paystack", flutterwave: "Flutterwave" };

/**
 * What the partner says about one payment, read from the partner, never from the person's browser. "reversed" means
 * the money went back after it was paid (a chargeback or refund): a paid top-up then has its credits taken back
 * (migration 0105, S-251); one never credited is simply not paid.
 */
export type Verified = { status: "paid" | "failed" | "pending" | "reversed"; amountMinor: number; currency: string; reference: string; providerRef: string | null };

/** One partner. */
export type TopupGateway = {
  key: GatewayKey;
  /** Opens the partner's hosted page for this payment and returns its address. */
  start(p: { reference: string; amountMinor: number; currency: string; email: string; returnUrl: string }, signal: AbortSignal): Promise<string>;
  /** Asks the partner how a payment ended. */
  verify(reference: string, signal: AbortSignal): Promise<Verified>;
  /** Checks a webhook really came from the partner (on the raw body) and returns the payment reference, or null. */
  webhookReference(body: string, headers: Headers): string | null;
};

/** The partner didn't answer, or refused our key. Nothing was charged; the person is told to try again. */
export class GatewayUnavailable extends Error {
  constructor(public detail: string) { super("The payment page isn’t responding right now. Nothing was charged. Try again in a few minutes."); this.name = "GatewayUnavailable"; }
}

/** Each partner's answers time out after 15 seconds, so a slow partner can't hold a request. */
const TIMEOUT_MS = 15_000;

async function call(url: string, init: RequestInit, signal: AbortSignal, name: string): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) });
  } catch (e) { throw new GatewayUnavailable(`${name}: ${(e as Error).name}`); }
  const text = await res.text();
  if (res.status === 401 || res.status === 403) throw new GatewayUnavailable(`${name} refused our key (${res.status})`);
  if (res.status >= 500 || res.status === 429) throw new GatewayUnavailable(`${name} answered ${res.status}`);
  try { return JSON.parse(text) as Record<string, unknown>; } catch { throw new GatewayUnavailable(`${name} answered ${res.status} without JSON`); }
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | null => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);

/** Whether a payment page address is on the partner's own checkout host, so we never send a person elsewhere (S-258). */
function onHost(url: string | null, host: string): url is string {
  try { const u = new URL(url ?? ""); return u.protocol === "https:" && u.hostname === host; } catch { return false; }
}

/** Compares two strings in constant time (webhook secrets and signatures). */
function same(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Paystack: POST /transaction/initialize (amount in the smallest unit, kobo for naira) gives authorization_url;
 * GET /transaction/verify/:reference says how it ended; webhooks carry x-paystack-signature, HMAC-SHA512 of the raw
 * body with the secret key.
 */
function paystack(secret: string): TopupGateway {
  const headers = { authorization: `Bearer ${secret}`, "content-type": "application/json", accept: "application/json" };
  return {
    key: "paystack",
    async start(p, signal) {
      const r = await call("https://api.paystack.co/transaction/initialize", { method: "POST", headers,
        body: JSON.stringify({ email: p.email, amount: p.amountMinor, currency: p.currency, reference: p.reference, callback_url: p.returnUrl }) }, signal, "Paystack");
      const url = str(obj(r.data).authorization_url);
      if (r.status !== true || !onHost(url, "checkout.paystack.com")) throw new GatewayUnavailable(`Paystack didn't open a page: ${String(r.message ?? "").slice(0, 120)}`);
      return url;
    },
    async verify(reference, signal) {
      const r = await call(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, { method: "GET", headers }, signal, "Paystack");
      const d = obj(r.data);
      const s = str(d.status);
      // "abandoned" means started but not finished yet (a bank transfer or USSD can still complete), so it stays
      // waiting; only a definite failure is "failed" (S-249). "reversed" is its own answer, so a paid top-up whose
      // money went back has its credits taken back (S-251).
      return { status: s === "success" ? "paid" : s === "failed" ? "failed" : s === "reversed" ? "reversed" : "pending",
        amountMinor: Number(d.amount ?? 0), currency: String(d.currency ?? ""), reference: String(d.reference ?? ""), providerRef: str(d.id) };
    },
    webhookReference(body, h) {
      const sig = h.get("x-paystack-signature") ?? "";
      if (!same(createHmac("sha512", secret).update(body).digest("hex"), sig)) return null;
      // A payment result carries data.reference; a refund or dispute notice names the payment differently, so look
      // there too, or those notices would never find their top-up (S-335).
      try {
        const d = obj((JSON.parse(body) as Record<string, unknown>).data);
        return str(d.reference) ?? str(d.transaction_reference) ?? str(obj(d.transaction).reference);
      } catch { return null; }
    },
  };
}

/**
 * Flutterwave (v3): POST /v3/payments gives data.link; GET /v3/transactions/verify_by_reference?tx_ref= says how it
 * ended (amount in major units, so naira not kobo); webhooks carry verif-hash, the secret hash set on the dashboard.
 */
function flutterwave(secret: string, hash: string | null): TopupGateway {
  const headers = { authorization: `Bearer ${secret}`, "content-type": "application/json", accept: "application/json" };
  return {
    key: "flutterwave",
    async start(p, signal) {
      const r = await call("https://api.flutterwave.com/v3/payments", { method: "POST", headers,
        body: JSON.stringify({ tx_ref: p.reference, amount: (p.amountMinor / 100).toFixed(2), currency: p.currency, redirect_url: p.returnUrl,
          customer: { email: p.email }, customizations: { title: "Wallet top-up" } }) }, signal, "Flutterwave");
      const url = str(obj(r.data).link);
      if (r.status !== "success" || !onHost(url, "checkout.flutterwave.com")) throw new GatewayUnavailable(`Flutterwave didn't open a page: ${String(r.message ?? "").slice(0, 120)}`);
      return url;
    },
    async verify(reference, signal) {
      const r = await call(`https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`, { method: "GET", headers }, signal, "Flutterwave");
      const d = obj(r.data);
      const s = str(d.status);
      return { status: s === "successful" ? "paid" : s === "failed" || s === "cancelled" ? "failed" : "pending",
        amountMinor: Math.round(Number(d.amount ?? 0) * 100), currency: String(d.currency ?? ""), reference: String(d.tx_ref ?? ""), providerRef: str(d.id) };
    },
    webhookReference(body, h) {
      if (!hash || !same(hash, h.get("verif-hash") ?? "")) return null;
      try {
        const b = JSON.parse(body) as Record<string, unknown>;
        const d = obj(b.data);
        return str(d.tx_ref) ?? str(b.txRef) ?? str(obj(d.transaction).tx_ref);
      } catch { return null; }
    },
  };
}

let override: Partial<Record<GatewayKey, TopupGateway | null>> | undefined;
/** Tests only: stand-in partners (null = not connected). Pass undefined to go back to the real ones. */
export function setTopupGateways(g: Partial<Record<GatewayKey, TopupGateway | null>> | undefined) { override = g; }

/**
 * One partner, or null when its key isn't set. Refuses live keys until go-live (docs/integration-rulebook.md): Paystack
 * test keys start sk_test_, Flutterwave's FLWSECK_TEST-.
 */
export function topupGateway(key: GatewayKey): TopupGateway | null {
  if (override !== undefined) return override[key] ?? null;
  if (key === "paystack") {
    const k = process.env.PAYSTACK_SECRET_KEY?.trim();
    if (!k) return null;
    if (!k.startsWith("sk_test_")) throw new Error("PAYSTACK_SECRET_KEY must be a test key (sk_test_…) until go-live");
    return paystack(k);
  }
  const k = process.env.FLUTTERWAVE_SECRET_KEY?.trim();
  if (!k) return null;
  if (!k.startsWith("FLWSECK_TEST-")) throw new Error("FLUTTERWAVE_SECRET_KEY must be a test key (FLWSECK_TEST-…) until go-live");
  return flutterwave(k, process.env.FLUTTERWAVE_WEBHOOK_HASH?.trim() || null);
}

/** The partners that are connected now, for the wallet page. */
export function connectedGateways(): GatewayKey[] {
  return GATEWAYS.filter((k) => { try { return !!topupGateway(k); } catch { return false; } });
}
