/**
 * Number formats for the SMS gateway screens. Money is held in micro-credits (µcr, 1 credit = 1,000,000) and never as
 * a float in the database; these only turn it into text for people, so rounding here never changes a charge.
 */

/** Whole numbers with thousands separators; counts that hit the 1,000,001 cap show as "1,000,000+". */
export const n = (v: number) => (v > 1_000_000 ? "1,000,000+" : v.toLocaleString("en-GB"));

/** Credits from µcr, to four decimals (a part often costs a fraction of a credit). */
export const credits = (ucr: number | null) => (ucr === null ? "—" : (ucr / 1_000_000).toLocaleString("en-GB", { minimumFractionDigits: 4, maximumFractionDigits: 4 }));

/** A share as a percent with one decimal, or a dash when there is nothing to divide. */
export const pct = (part: number, whole: number) => (whole ? `${((part / whole) * 100).toFixed(1)}%` : "—");

// The same lists as messaging.minor_digits (migration 0085), so a price typed here is stored as the database reads it.
const ZERO = new Set(["JPY", "KRW", "VND", "CLP", "ISK", "PYG", "UGX", "RWF", "BIF", "DJF", "GNF", "KMF", "XAF", "XOF", "XPF", "VUV"]);
const THREE = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);

/** How many minor-unit digits a currency has (ISO 4217): 0 for UGX, 3 for KWD, otherwise 2. */
export const minorDigits = (currency: string) => (ZERO.has(currency) ? 0 : THREE.has(currency) ? 3 : 2);

/** A partner's buying price: stored in thousandths of the currency's minor unit, shown in the main unit. */
export function buying(milliMinor: number | null, currency: string | null): string {
  if (milliMinor === null || !currency) return "—";
  const digits = minorDigits(currency);
  return `${currency} ${(milliMinor / 1000 / 10 ** digits).toLocaleString("en-GB", { minimumFractionDigits: digits, maximumFractionDigits: digits + 3 })}`;
}

/** How long ago, in plain words. */
export function ago(d: Date | string | null, now = Date.now()): string {
  if (!d) return "never";
  const s = Math.max(0, Math.round((now - new Date(d).getTime()) / 1000));
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

/** The type of message, in the words the screens use. */
export const CLASS_LABEL: Record<string, string> = { otp: "One-time codes", transactional: "Transactional", marketing: "Marketing", "*": "Every type" };

// Network names for the keys the gateway uses (products/messaging/messaging/text.ts). Other networks show their key.
const NETWORKS: Record<string, string> = { mtn: "MTN", airtel: "Airtel", glo: "Glo", "9mobile": "9mobile", other: "Other networks", "*": "Every network" };

/** A network key as people know it, like "MTN" for mtn. */
export const network = (key: string) => NETWORKS[key] ?? key;
