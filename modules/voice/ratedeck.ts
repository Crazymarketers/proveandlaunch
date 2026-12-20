/**
 * Rate decks: the price lists carriers send us (usually CSV), one cost per destination prefix.
 *
 * A deck is checked as a whole: one bad line refuses the whole upload, with every problem listed by line number,
 * because loading half a deck would leave some destinations priced from the old deck and some from the new one.
 */
import { parseMoney } from "./money";
import { MAX_PREFIX_DIGITS } from "./prefix";

/** One priced destination in a deck. */
export interface DeckRow { prefix: string; destination: string; costMicros: number }

/** A problem on one line of an upload (line 1 is the header). */
export interface DeckError { line: number; message: string }

/** Largest deck one upload accepts. Full A–Z wholesale decks run to about 60,000 prefixes; this leaves room. */
export const MAX_DECK_ROWS = 100_000;

/** How many problems are listed before the rest are summarised, so a wrong file doesn't produce a huge message. */
const MAX_ERRORS = 50;

const PREFIX_NAMES = ["prefix", "dial code", "dialcode", "code", "dial prefix", "dialling code", "dialing code"];
const PRICE_NAMES = ["price", "rate", "cost", "rate/min", "price/min", "per minute"];
const DEST_NAMES = ["destination", "description", "name", "country"];

/** Splits one CSV line, honouring double quotes, with the deck's own separator. */
function splitLine(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { cur += '"'; i++; } else quoted = !quoted;
    } else if (ch === sep && !quoted) { out.push(cur.trim()); cur = ""; }
    else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

/**
 * Destination names are shown on screens and may be exported to spreadsheets: control characters are removed, and a
 * leading = + - @ is dropped so a carrier's file can't plant a spreadsheet formula.
 */
function cleanText(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f]/g, "").replace(/^[=+\-@\s]+/, "").slice(0, 120);
}

/** Cleans a prefix the way carriers write them: "+234 803" and "00447" both mean the digits after the plus. */
function cleanPrefix(raw: string): string | null {
  let p = raw.replace(/[\s\-()]/g, "");
  if (p.startsWith("+")) p = p.slice(1);
  else if (p.startsWith("00")) p = p.slice(2);
  return new RegExp(`^[1-9]\\d{0,${MAX_PREFIX_DIGITS - 1}}$`).test(p) ? p : null;
}

/**
 * Reads a carrier's deck. Accepts comma, semicolon or tab separators and the common names for the prefix, destination
 * and price columns. Returns either all rows (no errors) or no rows and the list of problems.
 */
export function parseRateDeck(text: string): { rows: DeckRow[]; errors: DeckError[] } {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const header = lines[0] ?? "";
  const sep = [";", "\t", ","].find((s) => header.includes(s)) ?? ",";
  const cols = splitLine(header, sep).map((c) => c.toLowerCase());
  const pi = cols.findIndex((c) => PREFIX_NAMES.includes(c));
  const ci = cols.findIndex((c) => PRICE_NAMES.includes(c));
  const di = cols.findIndex((c) => DEST_NAMES.includes(c));
  if (pi < 0 || ci < 0) {
    return { rows: [], errors: [{ line: 1, message: "The first line needs a prefix (or dial code) column and a price (or rate) column." }] };
  }

  const body = lines.slice(1).map((l, i) => ({ l, line: i + 2 })).filter(({ l }) => l.trim() !== "");
  if (body.length > MAX_DECK_ROWS) {
    return { rows: [], errors: [{ line: 1, message: `This file has ${body.length} rows; one upload takes at most ${MAX_DECK_ROWS}. Split it and upload each part.` }] };
  }

  const rows: DeckRow[] = [];
  const errors: DeckError[] = [];
  const seen = new Map<string, number>();
  for (const { l, line } of body) {
    const cells = splitLine(l, sep);
    const prefix = cleanPrefix(cells[pi] ?? "");
    const cost = parseMoney(cells[ci] ?? "");
    if (!prefix) { errors.push({ line, message: `"${(cells[pi] ?? "").slice(0, 20)}" is not a dialling prefix (digits only, not starting with 0).` }); continue; }
    const first = seen.get(prefix);
    // Duplicates are checked before the price, so a repeated prefix is reported even when its first line was bad.
    if (first) { errors.push({ line, message: `Prefix ${prefix} appears twice (first on line ${first}).` }); continue; }
    seen.set(prefix, line);
    if (cost == null) { errors.push({ line, message: `The price "${(cells[ci] ?? "").slice(0, 20)}" isn't a plain number such as 0.0042.` }); continue; }
    rows.push({ prefix, destination: di >= 0 ? cleanText(cells[di] ?? "") : "", costMicros: cost });
  }
  if (errors.length > MAX_ERRORS) {
    const extra = errors.length - MAX_ERRORS;
    errors.length = MAX_ERRORS;
    errors.push({ line: 0, message: `…and ${extra} more problems.` });
  }
  return errors.length ? { rows: [], errors } : { rows, errors };
}

/** How a new deck differs from the live one, shown before the super admin makes it live. */
export interface DeckDiff { up: number; down: number; added: number; removed: number; same: number }

/** Counts prices that went up, down, appeared, disappeared or stayed the same. */
export function diffDeck(next: readonly DeckRow[], live: readonly DeckRow[]): DeckDiff {
  const old = new Map(live.map((r) => [r.prefix, r.costMicros]));
  const d: DeckDiff = { up: 0, down: 0, added: 0, removed: 0, same: 0 };
  const nextPrefixes = new Set<string>();
  for (const r of next) {
    nextPrefixes.add(r.prefix);
    const was = old.get(r.prefix);
    if (was == null) d.added++;
    else if (r.costMicros > was) d.up++;
    else if (r.costMicros < was) d.down++;
    else d.same++;
  }
  for (const p of old.keys()) if (!nextPrefixes.has(p)) d.removed++;
  return d;
}
