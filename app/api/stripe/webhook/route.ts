/**
 * Route `/api/stripe/webhook`: Stripe events for platform billing (plans, credit packs, invoices). The signature is checked on the raw body
 * and each event is claimed once before anything is parsed.
 */
import { handleStripeEvent, reportPaymentsFailure, verifyWebhook } from "@/platform/billing/stripe";
import { readCapped } from "@/shared/security/body";
import { dispatchEvents } from "@/shared/events/consume";
import "@/platform/billing/receipts"; // registers the receipt email consumer

/**
 * Stripe's webhook. The signature is checked against the raw body with STRIPE_WEBHOOK_SECRET before
 * anything is read; each event is claimed once, so Stripe's retries do nothing twice.
 */
export async function POST(req: Request) {
  const body = await readCapped(req, 1_000_000);
  if (body === null) return new Response("Too large", { status: 413 });
  let event;
  try {
    event = await verifyWebhook(body, req.headers.get("stripe-signature"));
  } catch {
    return new Response("Bad signature", { status: 400 });
  }
  try {
    const outcome = await handleStripeEvent(event);
    // Send a paid invoice's receipt now rather than at the next scheduled run. Best effort: the scheduler retries.
    if (event.type === "invoice.paid") await dispatchEvents(20).catch((e: Error) => console.warn(JSON.stringify({ level: "warn", msg: "event dispatch failed", error: e.message.slice(0, 200) })));
    return Response.json({ received: true, outcome });
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "stripe webhook failed", type: event.type, id: event.id, error: (e as Error).message }));
    // Stripe retries for three days; the super admin hears about it now rather than when a business notices.
    await reportPaymentsFailure(`A Stripe event (${event.type}) couldn’t be applied and Stripe will resend it. Last error: ${(e as Error).message.slice(0, 200)}`);
    return new Response("Try again", { status: 500 });
  }
}
