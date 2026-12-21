/**
 * Destination prefixes. Calls are priced and routed by the longest dialling prefix that matches the number called
 * (234803 for MTN Nigeria beats 234 for Nigeria), which is how every carrier's rate deck is written.
 */

/** Longest prefix the network stores: an E.164 number has at most 15 digits. */
export const MAX_PREFIX_DIGITS = 15;

/** The digits of an E.164 number ("+2348031234567" → "2348031234567"), or null if it is not E.164. */
export function digitsOf(e164: string): string | null {
  return /^\+[1-9]\d{1,14}$/.test(e164) ? e164.slice(1) : null;
}

/** Every prefix of a digit string, longest first, so one indexed `prefix = any(...)` query finds all matches. */
export function prefixesOf(digits: string): string[] {
  const out: string[] = [];
  for (let n = Math.min(digits.length, MAX_PREFIX_DIGITS); n > 0; n--) out.push(digits.slice(0, n));
  return out;
}

/** The longest known prefix that starts the number, or null when none does. */
export function longestMatch(digits: string, known: ReadonlySet<string>): string | null {
  return prefixesOf(digits).find((p) => known.has(p)) ?? null;
}
