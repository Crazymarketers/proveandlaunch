/** Airtime and bills words and sums for the browser and the server pages (BetaSMS spec phase 5c): no server code here. */

/** What each kind of product is, in plain words. */
export const BILL_KIND_WORDS: Record<"airtime" | "data" | "electricity" | "tv", string> = { airtime: "Airtime", data: "Data bundle", electricity: "Electricity", tv: "TV subscription" };
/** What the account number is called for each kind. */
export const ACCOUNT_WORDS: Record<"airtime" | "data" | "electricity" | "tv", string> = { airtime: "Phone number", data: "Phone number", electricity: "Meter number", tv: "Smartcard number" };
/** An order's state in plain words, and the tag it wears. Unclear orders read as being checked, never as failed. */
export const ORDER_STATE: Record<"waiting" | "sending" | "checking" | "review" | "done" | "failed", [string, string]> = {
  waiting: ["Paying", "lime"], sending: ["Paying", "lime"], checking: ["Checking with the biller", "warn"], review: ["Checking with the biller", "warn"],
  done: ["Delivered", "ok"], failed: ["Not delivered, credits returned", "ghost"],
};
/** Kobo as naira, like ₦1,500 or ₦1,500.50. */
export const naira = (minor: number) => "₦" + (minor / 100).toLocaleString("en-GB", { minimumFractionDigits: minor % 100 ? 2 : 0, maximumFractionDigits: 2 });
/** Credits for an amount (kobo) and a fee percentage, rounded up the same way the database charges. */
export const creditsFor = (amountMinor: number, feePct: number, koboPerCredit: number) => Math.ceil((amountMinor + Math.ceil((amountMinor * feePct) / 100)) / koboPerCredit);
