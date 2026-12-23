/**
 * `/api/nl/u/<token>`: unsubscribe from a newsletter's business (BetaSMS spec phase 5b).
 * POST is one-click unsubscribe (RFC 8058): mail apps call it from the List-Unsubscribe header and it takes effect at
 * once. GET (a person clicking the footer link) opens a page with a button instead, because link checkers in mail
 * systems follow links and must not unsubscribe anyone. Public; the per-recipient token is the only key.
 */
import { newsletterEvent } from "@/products/messaging/messaging";
import { appUrl } from "@/shared/config";

export async function POST(_req: Request, { params }: { params: Promise<{ t: string }> }) {
  const { t } = await params;
  await newsletterEvent(t, "unsubscribe");
  return new Response("You’re unsubscribed.", { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

export async function GET(_req: Request, { params }: { params: Promise<{ t: string }> }) {
  const { t } = await params;
  return new Response(null, { status: 303, headers: { Location: `${appUrl()}/unsubscribe/${encodeURIComponent(t)}`, "Cache-Control": "no-store" } });
}
