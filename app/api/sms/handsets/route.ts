/**
 * Route `POST /api/sms/handsets`: the forwarding app on one of our test handsets reports a text it received (finding
 * IND-024 G9, migration 0119). Nobody is signed in; the app proves itself with the handset's key in `x-handset-key`
 * (only its hash is stored). The body is JSON `{ "text": "...", "from": "..." }`, `from` being the sender the phone
 * showed, when the app can read it (it catches a text that arrived under a swapped name). The answer is always 204 for a well-formed
 * request, matched or not, so the endpoint can't be used to test keys or guess codes; a bad body is 400.
 */
import { readCapped } from "@/shared/security/body";
import { recordHandsetText } from "@/products/messaging/messaging";

export const dynamic = "force-dynamic";

/** One received text. A long text is at most a few kilobytes even in several parts. */
export async function POST(req: Request) {
  const body = await readCapped(req, 8_000);
  if (body === null) return new Response("Too large", { status: 413 });
  let text: unknown, from: unknown;
  try { ({ text, from } = JSON.parse(body) as { text?: unknown; from?: unknown }); } catch { return new Response("Bad request", { status: 400 }); }
  if (typeof text !== "string" || (from !== undefined && from !== null && typeof from !== "string")) return new Response("Bad request", { status: 400 });
  try {
    await recordHandsetText(req.headers.get("x-handset-key") ?? "", text, typeof from === "string" ? from : null);
  } catch (e) {
    // Logged without the key or the text; the app retries on 5xx.
    console.error(JSON.stringify({ level: "error", msg: "handset report failed", error: (e as Error).message.slice(0, 200) }));
    return new Response("Try again", { status: 503 });
  }
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
