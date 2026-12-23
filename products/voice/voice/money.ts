/**
 * Money for the voice network, kept in whole micro-units (one millionth of a currency unit).
 *
 * Why micro-units: carrier rates are quoted to four or more decimals ($0.0049 a minute). Floating-point numbers drift
 * on sums like that, so every price is parsed from text straight into an integer and compared as an integer.
 */

/** One currency unit in micro-units. */
export const MICROS = 1_000_000;

const MONEY_TEXT = /^(\d{1,9})(?:\.(\d{1,6}))?$/;

/** Largest amount the database stores (100,000 units, the cap on every voice money column). */
export const MAX_MONEY_MICROS = 100_000 * MICROS;

/**
 * Reads a price typed by a person or found in a carrier's rate deck.
 * Returns null for anything that is not a plain non-negative decimal with at most six decimals, so a malformed deck
 * line is refused rather than guessed ("1e3", "-1", "0.0000005" are all refused).
 */
export function parseMoney(text: string): number | null {
  const m = MONEY_TEXT.exec(text.trim());
  if (!m) return null;
  const whole = Number(m[1]);
  const frac = Number((m[2] ?? "").padEnd(6, "0"));
  const micros = whole * MICROS + frac;
  // Above the database's cap: refuse here so a bad line gets a sentence, not a failed insert.
  return micros > MAX_MONEY_MICROS ? null : micros;
}

const SYMBOLS: Record<string, string> = { USD: "$", NGN: "₦", GBP: "£", EUR: "€" };

/**
 * Shows a price with at least two decimals and as many more as it needs (up to six), so a per-minute rate such as
 * $0.0049 is never rounded to "$0.00". Currencies without a well-known symbol show their code.
 */
export function formatMoney(micros: number, currency: string): string {
  const sign = micros < 0 ? "-" : "";
  const abs = Math.abs(Math.trunc(micros));
  const whole = Math.floor(abs / MICROS);
  let frac = String(abs % MICROS).padStart(6, "0").replace(/0+$/, "");
  if (frac.length < 2) frac = frac.padEnd(2, "0");
  const symbol = SYMBOLS[currency];
  const amount = `${whole}.${frac}`;
  return symbol ? `${sign}${symbol}${amount}` : `${sign}${currency} ${amount}`;
}

/**
 * Converts an amount to US dollar micro-units so trunks priced in different currencies can be compared.
 * `usdPerUnit` maps a currency to the micro-dollars one unit is worth on the dated rate (voice.fx_rates).
 * Returns null when there is no rate: a trunk we cannot price is never used, rather than priced by a guess.
 */
export function toUsdMicros(micros: number, currency: string, usdPerUnit: ReadonlyMap<string, number>): number | null {
  if (currency === "USD") return micros;
  const rate = usdPerUnit.get(currency);
  if (rate == null) return null;
  // BigInt keeps the product exact; round half up to the nearest micro-dollar.
  const product = BigInt(micros) * BigInt(rate);
  return Number((product + BigInt(MICROS / 2)) / BigInt(MICROS));
}
