/**
 * Number formats for the Marketing SMS screens. Money is held in micro-credits (1 credit = 1,000,000) and is never a
 * float in the database; these only turn it into text, so rounding here never changes a charge.
 */

/** Whole numbers with thousands separators; a capped count shows as "1,000,000+". */
export const n = (v: number) => (v > 1_000_000 ? "1,000,000+" : v.toLocaleString("en-GB"));
/** Credits from micro-credits: whole credits for big sums, up to four decimals for one part. */
export const credits = (ucr: number | null) => (ucr === null ? "—" : (ucr / 1_000_000).toLocaleString("en-GB", { maximumFractionDigits: Math.abs(ucr) >= 100_000_000 ? 0 : 4 }));
/** A share as a percent with one decimal, or a dash. */
export const pct = (part: number, whole: number) => (whole ? `${((part / whole) * 100).toFixed(1)}%` : "—");

/** A campaign's state in plain words, and the tag it wears. */
export function campaignState(c: { status: string; startAt: Date | null; statusReason: string | null; recipients: number; accepted: number }): [string, string] {
  if (c.status === "running" && c.startAt && new Date(c.startAt).getTime() > Date.now()) return [`Starts ${new Date(c.startAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}`, ""];
  if (c.status === "running") return [`Sending ${c.recipients ? Math.floor((c.accepted / c.recipients) * 100) : 0}%`, "lime"];
  if (c.status === "paused") return [c.statusReason === "no_credit" ? "Paused: out of credits" : c.statusReason && c.statusReason !== "by_business" ? "Paused by us" : "Paused", "alert"];
  if (c.status === "done") return ["Done", "ok"];
  if (c.status === "stopped") return ["Stopped", "ghost"];
  return ["Draft", ""];
}

// Network names as people know them (the gateway's keys, products/messaging/messaging/text.ts). These are mobile networks, not
// our partners, so a business may see them: the owner asked for the per-network breakdown before Send (11 Dec 2026).
const NETWORKS: Record<string, string> = { mtn: "MTN", airtel: "Airtel", glo: "Glo", "9mobile": "9mobile", other: "Other networks" };
/** A network key as people know it, like "MTN" for mtn. */
export const network = (key: string) => NETWORKS[key] ?? key;
/** Credits rounded down to two decimals, for a balance: it never shows more than is really there (finding S-167). */
export const creditsDown = (ucr: number) => (Math.floor(ucr / 10_000) / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** The platform's credit value, when published: what one credit is worth in money (messaging.my_credit_value). */
export type CreditValue = { currency: string; minorPerCredit: number } | null;
/**
 * Micro-credits as money in the credit's currency, like "₦12,400.00" (BetaSMS spec: "units presented in naira and
 * units"). Null when no credit value is published. For display only: charges are always in credits.
 */
export function money(ucr: number, cv: CreditValue): string | null {
  if (!cv) return null;
  const major = (ucr / 1_000_000) * cv.minorPerCredit / 100;
  try { return major.toLocaleString("en-GB", { style: "currency", currency: cv.currency, currencyDisplay: "narrowSymbol" }); }
  catch { return `${cv.currency} ${major.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`; }
}
