/**
 * Change notifications from a person's own calendar (Google push channels, Microsoft Graph subscriptions). The last path
 * segment is that person's private notification address. A verified notice only asks us to re-read their meetings from
 * their calendar (after the reply, so the provider gets its answer fast); nothing in the notice itself is trusted.
 */
import { after } from "next/server";
import { receiveCalendarNotification } from "@/platform/integrations";
import { syncMeetings } from "@/products/launch/sales";
import { readCapped } from "@/shared/security/body";

export async function POST(req: Request, ctx: { params: Promise<{ provider: string; address: string }> }) {
  const { provider, address } = await ctx.params;
  const raw = await readCapped(req, 200_000);
  if (raw === null) return new Response(null, { status: 413 });
  const r = await receiveCalendarNotification({ providerKey: provider, address, raw, headers: req.headers, query: new URL(req.url).searchParams }).catch((e: Error) => {
    console.error(JSON.stringify({ level: "error", msg: "calendar notification failed", provider: provider.slice(0, 60), error: e.message.slice(0, 200) }));
    return { status: 500 as const, body: undefined, contentType: undefined, sync: undefined };
  });
  if (r.sync) {
    const who = r.sync;
    after(() => syncMeetings(who).catch((e: Error) => console.error(JSON.stringify({ level: "error", msg: "meeting sync failed", error: e.message.slice(0, 200) }))));
  }
  return new Response(r.body ?? null, { status: r.status, headers: r.contentType ? { "content-type": r.contentType, "x-content-type-options": "nosniff" } : undefined });
}
