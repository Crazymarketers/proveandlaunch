/**
 * The number lookup contract (IND-024 G10, HLR / MNP): which network a mobile number is on today. In Nigeria and many
 * other countries people keep their number when they move networks (mobile number portability), so the prefix only
 * says where a number started. Routing and pricing by the prefix then sends a ported number down the wrong network's
 * route, at the wrong price, and counts it under the wrong network. One contract so any number of lookup partners can
 * be plugged in (owner's rule, 20 Dec 2026: every capability supports multiple providers).
 */

import type { CallOpts, Metered } from "./common";
import type { Sync } from "./data";

/** One number's answer. */
export type NumberLookupResult = {
  /** As asked: digits with the country code, no +. */
  msisdn: string;
  /** Our network key for where it is now (mtn, airtel, glo, 9mobile, ...), or null when the partner couldn't tell. */
  network: string | null;
  /** Whether the partner says it moved from its original network; null when it didn't say. */
  ported: boolean | null;
};

/** A number lookup partner. */
export interface NumberLookupProvider {
  /**
   * Looks up to 100 numbers (digits with country code) in one call. A number the partner can't answer for comes back
   * with network null; numbers missing from the answer are treated the same way.
   */
  lookup(msisdns: string[], o: CallOpts): Promise<Metered<NumberLookupResult[]>>;
  /** Checks access without spending anything. */
  sync(o: CallOpts): Promise<Sync>;
}
