/**
 * Route `POST /api/ussd/<partner>`: every step of a USSD dial, sent by the network's USSD partner (BetaSMS spec phase
 * 5d). Nobody is signed in. The partner's adapter checks the request really came from it before anything is read
 * (platform/integrations/ussd.ts); an unknown partner is 404 and an unchecked request 401, and neither touches the
 * database. The answer is the next screen in the partner's format, or the end of the dial.
 */
import { readCapped } from "@/shared/security/body";
import { ussdPartner } from "@/platform/integrations";
import { ussdRequest, USSD_UNAVAILABLE } from "@/products/messaging/messaging";

export const dynamic = "force-dynamic";

/** One step of a dial. Partners wait only a few seconds, so this never calls out to anyone. */
export async function POST(req: Request, ctx: { params: Promise<{ provider: string }> }) {
  const { provider } = await ctx.params;
  const partner = ussdPartner(provider);
  if (!partner) return new Response("Not found", { status: 404 });
  // A real step is a few hundred bytes.
  const body = await readCapped(req, 4_000);
  if (body === null) return new Response("Too large", { status: 413 });
  const step = partner.adapter.parseRequest(body, req.headers);
  if (!step) return new Response("Unauthorised", { status: 401 });
  let answer: { kind: "CON" | "END"; text: string };
  try {
    answer = await ussdRequest(partner.key, step);
  } catch (e) {
    // The caller is told plainly; the failure goes to the logs without the number or what was typed.
    console.error(JSON.stringify({ level: "error", msg: "ussd step failed", partner: partner.key, error: (e as Error).message.slice(0, 200) }));
    answer = { kind: "END", text: USSD_UNAVAILABLE };
  }
  const r = partner.adapter.formatReply(answer.kind, answer.text);
  return new Response(r.body, { status: 200, headers: { "Content-Type": r.contentType, "Cache-Control": "no-store" } });
}
