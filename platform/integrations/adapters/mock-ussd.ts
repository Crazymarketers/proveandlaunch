/**
 * The demo USSD partner, for demo mode, tests and trying menus before a real partner is plugged in. It reads the common
 * form-encoded shape (sessionId, serviceCode, phoneNumber, text) and answers "CON …" to keep the dial open or
 * "END …" to close it, as plain text.
 *
 * Even the demo checks who is calling: the request must carry the key in USSD_WEBHOOK_KEY in an x-ussd-key header,
 * compared in constant time. With no key set it refuses everything, so a forgotten setting never leaves the menus (and
 * the charges that come with each dial) open to anyone on the internet.
 */
import { timingSafeEqual } from "node:crypto";
import type { UssdProvider, UssdRequest } from "../ports";

/** Longest field we accept from a request; a real dial never comes close. */
const FIELD_MAX = 200;

function keyMatches(given: string | null): boolean {
  const want = process.env.USSD_WEBHOOK_KEY ?? "";
  if (want.length < 16 || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The demo USSD adapter. */
export const mockUssdProvider: UssdProvider = {
  parseRequest(raw, headers): UssdRequest | null {
    if (!keyMatches(headers.get("x-ussd-key"))) return null;
    const f = new URLSearchParams(raw);
    const sessionId = f.get("sessionId") ?? "";
    const code = f.get("serviceCode") ?? "";
    const phone = f.get("phoneNumber") ?? "";
    const text = f.get("text") ?? "";
    if (!sessionId || !code || !phone) return null;
    if ([sessionId, code, phone, text].some((v) => v.length > FIELD_MAX)) return null;
    return { sessionId, code, phone, text };
  },
  formatReply(kind, text) {
    return { body: `${kind} ${text}`, contentType: "text/plain; charset=utf-8" };
  },
  async sync() { return { balance: null, balanceLabel: "Demo: no network carries these codes", rateLimitPct: null }; },
};
