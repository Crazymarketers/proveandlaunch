/**
 * How the privacy module recognises a person without keeping who they are: one-way fingerprints plus a masked label.
 *
 * Phones carry two fingerprints and a country code, and why:
 * - "loose": SHA-256("phone:<last 10 digits>") (hashSubject). The only one before migration 0084, and still what other
 *   modules store to link and erase records (texts, calls, consents, provider records). On its own it can't tell
 *   +44 20 7946 0958 from +1 207 946 0958, which made one person's STOP block another country's number.
 * - the country calling code ("44"), only when the number is written with its + country code. The opt-out list skips
 *   an entry with the same last 10 digits only when both sides have a country code and the codes differ; every other
 *   case (old entries, numbers without a code, the same number written two ways) still matches on the last 10 digits.
 * - "exact": SHA-256("phone:+<all digits>"), the row's identity, so one last-10 can be listed once per country.
 * privacy.opted_out_subjects (0084_optout_full_numbers.sql) has the rule. 0016_privacy.sql computes the loose
 * fingerprints in SQL to erase people; keep the two in step.
 */
import { createHash } from "node:crypto";

/** What a fingerprint stands for. */
export type Kind = "email" | "phone";

const EMAIL = /^[^\s@]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

/** Lower-cases and trims an email. */
export const normalizeEmail = (v: unknown): string => String(v ?? "").trim().toLowerCase();
/** Whether a value looks like an email address. */
export const isEmail = (v: unknown): boolean => { const e = normalizeEmail(v); return e.length <= 320 && EMAIL.test(e); };

/**
 * Digits only, and the last 10 of them, so "+1 512 555 0100" and "512-555-0100" are the same number. This is the
 * loose form: it also makes +44 20 7946 0958 and +1 207 946 0958 the same, which is why opt-outs use toStrictE164 first.
 */
export const normalizePhone = (v: unknown): string => { const d = String(v ?? "").replace(/\D/g, ""); return d.length > 10 ? d.slice(-10) : d; };
/** Whether a value has a phone number's digit count (7 to 15). */
export const isPhone = (v: unknown): boolean => { const d = String(v ?? "").replace(/\D/g, ""); return d.length >= 7 && d.length <= 15; };

// Two-digit country calling codes (ITU-T E.164). Codes starting with 1 or 7 are one digit; every other code is three
// digits. Calling codes are prefix-free, so this is enough to split any number, assigned or not, with no library.
const TWO_DIGIT_CODES = new Set(["20", "27", "30", "31", "32", "33", "34", "36", "39", "40", "41", "43", "44", "45", "46", "47", "48", "49", "51", "52", "53",
  "54", "55", "56", "57", "58", "60", "61", "62", "63", "64", "65", "66", "81", "82", "84", "86", "90", "91", "92", "93", "94", "95", "98"]);

/**
 * The country calling code of a number written with + ("+44 20 7946 0958" → "44"), or null when there is no + or it
 * isn't a whole international number (E.164: 8 to 15 digits, never starting with 0). No country is guessed for a
 * number without its code: a guess could be wrong, and those numbers fall back to last-10 matching against everything.
 * "00" is not read as "+" because the international prefix differs by country (011 from North America).
 */
export function callingCode(v: unknown): string | null {
  const raw = String(v ?? "").trim();
  if (!raw.startsWith("+")) return null;
  const d = raw.replace(/\(0\)/g, "").replace(/\D/g, ""); // "+44 (0)20 …": the (0) is dialled only inside the country
  if (d.length < 8 || d.length > 15 || d[0] === "0") return null;
  return d[0] === "1" || d[0] === "7" ? d[0] : TWO_DIGIT_CODES.has(d.slice(0, 2)) ? d.slice(0, 2) : d.slice(0, 3);
}

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
/**
 * SHA-256 of the normalised email or phone (prefixed with its kind), so nothing stores the value itself. For a phone
 * this is the loose (last-10) fingerprint, which other modules store; opt-out matching uses phoneSubject as well.
 */
export function hashSubject(kind: Kind, value: string): string {
  return sha(`${kind}:${kind === "email" ? normalizeEmail(value) : normalizePhone(value)}`);
}
/**
 * What the opt-out list keeps for a phone number: exact (full-number fingerprint, or null without a + country code),
 * loose (last 10 digits, always) and cc (the country calling code, or null). "phone:+…" can't equal a loose pre-image.
 */
export function phoneSubject(v: string): { exact: string | null; loose: string; cc: string | null } {
  const cc = callingCode(v);
  const digits = String(v).replace(/\(0\)/g, "").replace(/\D/g, "");
  return { exact: cc ? sha(`phone:+${digits}`) : null, loose: hashSubject("phone", v), cc };
}

/** For rate limiting the public page without storing anyone's network address. */
export const hashIp = (ip: string): string => sha(`ip:${ip}`);

/** Masks an email for display, like "jo•••@example.com". */
export function maskEmail(v: string): string {
  const e = normalizeEmail(v);
  const at = e.lastIndexOf("@");
  const local = e.slice(0, at);
  return `${local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2)}•••@${e.slice(at + 1)}`;
}
/** Masks a phone number for display, keeping the last four digits. */
export const maskPhone = (v: string): string => `••• ${String(v).replace(/\D/g, "").slice(-4)}`;

/**
 * One person's fingerprints. `hash` is what other modules store (hashSubject), used to erase their records; `exact`,
 * `loose` and `cc` are what the opt-out list matches on (privacy.opted_out_subjects): for an email, exact is its hash
 * and the rest null; for a phone, see phoneSubject.
 */
export type Subject = { kind: Kind; hash: string; exact: string | null; loose: string | null; cc: string | null; masked: string };

/** The fingerprints and a combined label for whatever was given. */
export function subjects(p: { email?: string | null; phone?: string | null }): { hashes: string[]; masked: string; items: Subject[] } {
  const items: Subject[] = [];
  if (p.email && isEmail(p.email)) { const h = hashSubject("email", p.email); items.push({ kind: "email", hash: h, exact: h, loose: null, cc: null, masked: maskEmail(p.email) }); }
  if (p.phone && isPhone(p.phone)) { const ph = phoneSubject(p.phone); items.push({ kind: "phone", hash: ph.loose, ...ph, masked: maskPhone(p.phone) }); }
  return { hashes: items.map((i) => i.hash), masked: items.map((i) => i.masked).join(" · "), items };
}

/**
 * The arguments for storing a subject (privacy.record_opt_out_subject / staff_opt_out): a phone with its country code
 * is stored by its full number, one without as a last-10 row (hash = loose), which blocks every country.
 */
export const optOutArgs = (s: Subject): [kind: Kind, hash: string, loose: string | null, cc: string | null] =>
  [s.kind, s.exact ?? s.hash, s.loose, s.exact ? s.cc : null];
