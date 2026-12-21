/**
 * Which country a dialled number belongs to, which numbers are premium-rate, and each country's emergency numbers.
 *
 * The edge (Kamailio) needs these to enforce a business's allowed countries and the premium block before a call
 * leaves our network, and to let emergency calls through every block. They live here, in one place, and travel to the
 * edge inside the network config (see netconfig.ts), so the app and the edge can never disagree.
 *
 * Scope: Nigeria, the US and the UK only (owner's decision, 21 Dec 2026). Any other destination is "XX" (not served)
 * and is refused until a country is added here on purpose.
 */

/** Countries the network serves today. */
export const SERVED_COUNTRIES = ["NG", "US", "GB"] as const;

/** Marks a destination we don't serve: refused at the edge for every business. */
export const NOT_SERVED = "XX";

/**
 * North American numbering plan area codes that are NOT the United States. +1 is shared by the US, Canada and about
 * twenty Caribbean countries; the Caribbean codes are the classic "one-ring" and premium-fraud destinations (they look
 * like a US call but are charged as international), so they must never inherit "US" from the +1 prefix.
 */
const NANP_CARIBBEAN = ["242", "246", "264", "268", "284", "345", "441", "473", "649", "658", "664", "721", "758", "767", "784", "809", "829", "849", "868", "869", "876"];
/** Canadian area codes. A Canadian number misread as US costs little, but we don't serve Canada, so they are listed too. */
const NANP_CANADA = ["204", "226", "236", "249", "250", "257", "263", "289", "306", "343", "354", "365", "367", "368", "382", "403", "416", "418", "428", "431", "437", "438", "450", "460", "468", "474", "506", "514", "519", "548", "579", "581", "584", "587", "604", "613", "639", "647", "672", "683", "705", "709", "742", "753", "778", "780", "782", "807", "819", "825", "867", "873", "879", "902", "905", "942",
  // Canadian non-geographic codes (shared across Canada, often toll-free or premium-style services).
  "600", "622", "633", "644", "655", "677", "688"];

/**
 * Dialling prefix → country, matched longest first. Unlisted prefixes are {@link NOT_SERVED}. The UK Crown Dependencies
 * (+44 1481, 1534, 1624, 7624) are left inside GB: they are on UK numbering and not a fraud route.
 */
export const COUNTRY_PREFIXES: Readonly<Record<string, string>> = Object.freeze({
  "234": "NG",
  "44": "GB",
  "1": "US",
  ...Object.fromEntries([...NANP_CARIBBEAN, ...NANP_CANADA].map((a) => [`1${a}`, NOT_SERVED])),
});

/**
 * Premium-rate and fraud-prone number ranges, blocked for every business whose limits say `premium_blocked` (the
 * default). UK: 09 premium, 084/087 and 118 service numbers, 070 "personal numbers" and 076 pagers (both widely used for
 * toll fraud; 076 also covers Isle of Man mobiles, +44 7624, accepted). US: 900 (976 is an exchange inside every area code, so it can't be blocked by prefix; the per-business
 * spend cap in step 3 covers it). Nigeria: no premium ranges found in public NCC numbering documents yet.
 * Satellite and international networks (+870, +881–883) are not served at all, so they need no entry.
 */
export const PREMIUM_PREFIXES: readonly string[] = ["449", "4487", "4484", "44118", "4470", "4476", "1900"];

/**
 * Emergency numbers per country, as dialled (not E.164). They bypass balance, channel, country and premium checks:
 * an emergency call must never be blocked by a commercial rule (UK GC A3, US 47 CFR 9, Nigeria 112).
 * Nigeria's unified number is 112; 199 (police) is still answered on every network.
 */
export const EMERGENCY_NUMBERS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  NG: ["112", "199"],
  GB: ["999", "112"],
  US: ["911"],
});

/** The country a number's digits belong to (longest listed prefix), or {@link NOT_SERVED}. */
export function countryOf(digits: string): string {
  for (let n = Math.min(digits.length, 4); n > 0; n--) {
    const c = COUNTRY_PREFIXES[digits.slice(0, n)];
    if (c) return c;
  }
  return NOT_SERVED;
}

/** True when the digits fall in a premium-rate range. */
export function isPremium(digits: string): boolean {
  return PREMIUM_PREFIXES.some((p) => digits.startsWith(p));
}
