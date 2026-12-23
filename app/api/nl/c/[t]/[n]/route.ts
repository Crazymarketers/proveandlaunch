/**
 * `GET /api/nl/c/<token>/<n>`: a link in a newsletter (BetaSMS spec phase 5b). Counts the click, then sends the reader
 * on to link n of that newsletter as stored when it was written, never to an address in the request, so the route
 * can't be used to send people elsewhere. Public; the per-recipient token is the only key. An unknown token or link
 * goes to the home page.
 */
import { newsletterEvent } from "@/products/messaging/messaging";
import { appUrl } from "@/shared/config";

export async function GET(_req: Request, { params }: { params: Promise<{ t: string; n: string }> }) {
  const { t, n } = await params;
  const r = await newsletterEvent(t, "click", Number(n)).catch(() => ({ link: null }));
  return new Response(null, { status: 302, headers: { Location: r.link ?? appUrl() + "/", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}
