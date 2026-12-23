/**
 * Phone number rules with no imports, shared by the server and the browser: clean-up to international digits, the
 * Nigerian network of a number, and the number tools from the BetaSMS spec (duplicate remover, network separator,
 * valid-number test). They mirror the gateway's own code (sms/gateway text/Msisdn.kt), so a list checked in the
 * browser gives the same counts the server and the gateway will.
 */

/** A number as E.164 digits (no plus), or null. Same rules as the gateway's Msisdn.normalise. */
export function normaliseMsisdn(raw: string, defaultCountry = "234"): string | null {
  let s = raw.trim().replace(/[\s\-().]/g, "");
  if (s.startsWith("+")) s = s.slice(1);
  else if (s.startsWith("00")) s = s.slice(2);
  else if (s.startsWith("0")) s = defaultCountry + s.slice(1);
  if (s.startsWith(defaultCountry + "0")) s = defaultCountry + s.slice(defaultCountry.length + 1);
  if (!/^[1-9][0-9]{7,14}$/.test(s)) return null;
  if (s.startsWith("234") && s.length !== 13) return null;
  return s;
}

const NG: Record<string, string> = {};
for (const p of ["703", "706", "803", "806", "810", "813", "814", "816", "903", "906", "913", "916", "704", "7025", "7026"]) NG[p] = "mtn";
for (const p of ["701", "708", "802", "808", "812", "901", "902", "904", "907", "911", "912"]) NG[p] = "airtel";
for (const p of ["705", "805", "807", "811", "815", "905", "915"]) NG[p] = "glo";
for (const p of ["809", "817", "818", "908", "909"]) NG[p] = "9mobile";

/** Country and network of a normalised number: NG with mtn, airtel, glo, 9mobile or other; other countries "other". */
export function numberPlace(msisdn: string): { country: string; network: string } {
  if (msisdn.startsWith("234") && msisdn.length === 13) {
    const n = msisdn.slice(3);
    return { country: "NG", network: NG[n.slice(0, 4)] ?? NG[n.slice(0, 3)] ?? "other" };
  }
  return { country: "XX", network: "other" };
}


/** What the number check found in a list: kept numbers (cleaned, first time seen, in order) and the counts. */
export type NumberCheck = {
  valid: string[]; invalid: number; duplicates: number;
  /** Kept numbers per network ("mtn", "airtel", "glo", "9mobile", "other"), for the network separator. */
  perNetwork: Record<string, number>;
};

/**
 * The free number tools in one pass (spec: "duplicate remover, network separator, test valid number"): cleans each
 * entry, drops what isn't a phone number, removes repeats (after clean-up, so 0803... and +234803... are one number)
 * and counts what is left per network.
 */
export function checkNumbers(raw: readonly string[], defaultCountry = "234"): NumberCheck {
  const seen = new Set<string>();
  const valid: string[] = [];
  const perNetwork: Record<string, number> = {};
  let invalid = 0, duplicates = 0;
  for (const r of raw) {
    const n = normaliseMsisdn(r, defaultCountry);
    if (!n) { invalid++; continue; }
    if (seen.has(n)) { duplicates++; continue; }
    seen.add(n);
    valid.push(n);
    const net = numberPlace(n).network;
    perNetwork[net] = (perNetwork[net] ?? 0) + 1;
  }
  return { valid, invalid, duplicates, perNetwork };
}

/** Splits cleaned numbers by network, keeping upload order within each (spec: "separate network for free"). */
export function splitByNetwork(numbers: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const n of numbers) {
    const net = numberPlace(n).network;
    const list = out.get(net);
    if (list) list.push(n); else out.set(net, [n]);
  }
  return out;
}

/** Pulls phone-number-like runs out of free text (pasted lists, a column of a file, a line of a .txt). */
export function numbersInText(text: string): string[] {
  return text.match(/\+?\d[\d ()-]{5,20}\d/g)?.map((x) => x.replace(/[ ()-]/g, "")).filter((x) => /^\+?\d{7,16}$/.test(x)) ?? [];
}
