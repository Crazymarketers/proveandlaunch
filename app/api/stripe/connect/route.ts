/**
 * Route `/api/stripe/connect`: Stripe Connect events from businesses' own Stripe accounts. Separate from the
 * platform billing webhook so the two never share a secret and a business's money is never mixed with ours.
 */
import { handleConnectEvent, verifyConnectWebhook } from "@/platform/payments";
import { readCapped } from "@/shared/security/body";
import { dispatchEvents } from "@/shared/events/consume";
import "@/products/launch/sales"; // registers the sales consumer that puts payments on the lead

/**
 * Stripe's Connect webhook: events from the businesses' own Stripe accounts (account status, invoices paid, failed,
 * voided). A separate endpoint from the platform's billing webhook, with its own signing secret
 * (STRIPE_CONNECT_WEBHOOK_SECRET). The signature is checked against the raw body before anything is read; each event
 * is claimed once, so Stripe's retries do nothing twice.
 */
export async function POST(req: Request) {
  const body = await readCapped(req, 1_000_000);
  if (body === null) return new Response("Too large", { status: 413 });
  let event;
  try {
    event = await verifyConnectWebhook(body, req.headers.get("stripe-signature"));
  } catch {
    return new Response("Bad signature", { status: 400 });
  }
  try {
    const outcome = await handleConnectEvent(event);
    // Put a payment on the lead now rather than at the next scheduled run. Best effort: the scheduler retries.
    if (event.type === "invoice.paid" || event.type === "invoice.payment_failed") {
      await dispatchEvents(20).catch((e: Error) => console.warn(JSON.stringify({ level: "warn", msg: "event dispatch failed", error: e.message.slice(0, 200) })));
    }
    return Response.json({ received: true, outcome });
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "stripe connect webhook failed", type: event.type, id: event.id, error: (e as Error).message.slice(0, 200) }));
    return new Response("Try again", { status: 500 });
  }
}
