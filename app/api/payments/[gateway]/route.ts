/**
 * Route `POST /api/payments/paystack` and `/api/payments/flutterwave`: the payment partners' webhooks for wallet
 * top-ups (BetaSMS spec phase 2). Nobody is signed in: the partner's signature is checked on the raw body before
 * anything is read (platform/billing/gateways.ts), the business is found from the unguessable top-up reference, and
 * the top-up is applied once, after asking the partner again how it ended. Anything unsigned is refused.
 */
import { readCapped } from "@/shared/security/body";
import { topupWebhook } from "@/platform/billing/wallet";

export const dynamic = "force-dynamic";

/** Takes one partner event. 200 for anything we handled or chose to ignore, so the partner stops resending it. */
export async function POST(req: Request, ctx: { params: Promise<{ gateway: string }> }) {
  const { gateway } = await ctx.params;
  if (gateway !== "paystack" && gateway !== "flutterwave") return new Response("Not found", { status: 404 });
  const body = await readCapped(req, 200_000);
  if (body === null) return new Response("Too large", { status: 413 });
  try {
    const outcome = await topupWebhook(gateway, body, req.headers);
    if (outcome === "bad_signature") return new Response("Bad signature", { status: 401 });
    return Response.json({ received: true, outcome });
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "top-up webhook failed", gateway, error: (e as Error).message.slice(0, 200) }));
    // The partner resends; the scheduled check and the return page also apply the top-up.
    return new Response("Try again", { status: 500 });
  }
}
