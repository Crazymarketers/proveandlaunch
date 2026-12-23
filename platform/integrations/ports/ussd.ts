/**
 * The USSD contract (BetaSMS spec phase 5d, USSD menus): a network's USSD partner calls us for every step of a dial,
 * and we answer with the next screen. Each partner sends the step and expects the answer in its own format, so the
 * adapter reads the request (after checking it really came from that partner) and writes the reply. One contract so
 * any number of USSD partners can carry our codes (owner's rule, 20 Dec 2026: every capability supports multiple
 * providers).
 */

import type { CallOpts } from "./common";
import type { Sync } from "./data";

/** One step of a dial, as every partner's request comes down to. */
export type UssdRequest = {
  /** The partner's id for this dial: the same on every step. */
  sessionId: string;
  /** The code dialled, like *347*12#. */
  code: string;
  /** The caller, in any format the partner sends; the caller cleans it. */
  phone: string;
  /** What the caller has pressed so far, joined with "*" ("" on the first step). */
  text: string;
};

/** A USSD partner. */
export interface UssdProvider {
  /**
   * Checks the request came from this partner (its signature, key or address) and reads it. Null when it didn't or
   * can't be read: the caller answers 401 and records nothing.
   */
  parseRequest(raw: string, headers: Headers): UssdRequest | null;
  /** The reply body and content type: keep the session open with the next screen, or end it. */
  formatReply(kind: "CON" | "END", text: string): { body: string; contentType: string };
  /** Checks access without spending anything. */
  sync(o: CallOpts): Promise<Sync>;
}
