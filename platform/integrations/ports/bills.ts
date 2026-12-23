/**
 * The bills contract (BetaSMS spec phase 5c, airtime and bills): check a meter or smartcard number, buy airtime, a
 * data bundle, an electricity token or a TV plan, and ask how a purchase went. One contract so any number of bills
 * providers can be plugged in (owner's rule, 20 Dec 2026: every capability supports multiple providers).
 *
 * Money moves here, so a purchase is never tried on a second provider after the first failed in an unclear way: it
 * might have gone through, and the customer would be paid twice. The caller asks the same provider instead.
 */

import type { CallOpts, Metered } from "./common";
import type { Sync } from "./data";

/** What can be bought. */
export type BillKind = "airtime" | "data" | "electricity" | "tv";

/** One purchase, already paid for in credits by the caller. */
export type BillPurchase = {
  /** Ours (the order id), so a retried request never buys twice. */
  ref: string;
  kind: BillKind;
  /** A network (mtn, airtel, glo, 9mobile) or a biller key. */
  biller: string;
  /** The provider's plan code for a bundle or TV plan; null for airtime and electricity. */
  code: string | null;
  /** A phone number in national format, or a meter or smartcard number. */
  account: string;
  /** In kobo. */
  amountMinor: number;
};

/** What a provider says about a purchase: delivered (with a token for electricity), still in progress, failed, or never seen. */
export type BillState = { state: "done" | "pending" | "failed" | "not_found"; providerRef: string | null; token: string | null };

/** A bills provider. */
export interface BillsProvider {
  /** The customer's name for a meter or smartcard number (shown to the buyer before paying); null when not known. */
  verifyAccount(a: { kind: BillKind; biller: string; account: string }, o: CallOpts): Promise<Metered<{ customerName: string | null }>>;
  /** Makes the purchase. Must be idempotent on ref. A refusal is a ProviderError of kind bad_request. */
  buy(p: BillPurchase, o: CallOpts): Promise<Metered<BillState>>;
  /** How a purchase went, by our ref. */
  checkOrder(ref: string, o: CallOpts): Promise<Metered<BillState>>;
  /** Checks access without spending anything. */
  sync(o: CallOpts): Promise<Sync>;
}
