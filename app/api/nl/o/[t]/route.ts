/**
 * `GET /api/nl/o/<token>`: the 1x1 image at the foot of a newsletter, which counts an open (BetaSMS spec phase 5b).
 * Public: the email's reader isn't signed in. Permission checked on the server: none; the random per-recipient token
 * (only its hash is stored) is the only key, and an unknown token does nothing. Always answers the same image, so the
 * route says nothing about whether a token exists. Opens are a guide: mail apps that block images don't count, and
 * some that pre-load images count without a person reading.
 */
import { newsletterEvent } from "@/products/messaging/messaging";

// A transparent 1x1 GIF.
const PIXEL = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

export async function GET(_req: Request, { params }: { params: Promise<{ t: string }> }) {
  const { t } = await params;
  await newsletterEvent(t, "open").catch(() => undefined);
  return new Response(PIXEL, { headers: { "Content-Type": "image/gif", "Cache-Control": "no-store, max-age=0", "Content-Length": String(PIXEL.length) } });
}
