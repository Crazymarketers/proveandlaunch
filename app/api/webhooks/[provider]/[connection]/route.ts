/**
 * Route `/api/webhooks/[provider]/[connection]`: provider events for an account a business connected. The private
 * address in the path picks the connection; the integrations module verifies the signature before parsing.
 */
import { MAX_WEBHOOK_BODY, receiveWebhook } from "@/platform/integrations";
import { readCapped } from "@/shared/security/body";
import { dispatchEvents } from "@/shared/events/consume";
import "@/products/launch/sales"; // registers the sales timeline consumer and the lead lookup for calls (platform/integrations/lead-lookup.ts)

/** Webhooks from an account a business connected. The last path segment is that account's private webhook address. */
export async function POST(req: Request, ctx: { params: Promise<{ provider: string; connection: string }> }) {
  const { provider, connection } = await ctx.params;
  const raw = await readCapped(req, MAX_WEBHOOK_BODY);
  if (raw === null) return new Response(null, { status: 413 });
  const r = await receiveWebhook({ providerKey: provider, connectionToken: connection, raw, headers: req.headers }).catch((e: Error) => {
    console.error(JSON.stringify({ level: "error", msg: "webhook failed", provider: provider.slice(0, 60), error: e.message.slice(0, 200) }));
    return { status: 500 as const };
  });
  // Put what just arrived on the leads' timelines now rather than at the next scheduled run. Best effort: the scheduler retries.
  if (r.status === 200 && (r as { outcome?: string }).outcome !== "duplicate") await dispatchEvents(50).catch((e: Error) => console.warn(JSON.stringify({ level: "warn", msg: "event dispatch failed", error: e.message.slice(0, 200) })));
  // Content-Type is sent even with no body: RingCentral rejects an address check without it.
  return new Response(null, { status: r.status, headers: "headers" in r && r.headers ? { ...r.headers, "content-type": "application/json" } : undefined });
}
