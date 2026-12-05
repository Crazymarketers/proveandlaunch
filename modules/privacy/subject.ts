import { createHash } from "node:crypto";

/**
 * How the privacy module recognises a person without keeping who they are. The opt-out list stores only
 * SHA-256("email:<address>") or SHA-256("phone:<last 10 digits>"), plus a masked label for staff.
 * shared/db/migrations/0016_privacy.sql computes the same fingerprints in SQL; keep the two in step.
 */
export type Kind = "email" | "phone";

const EMAIL = /^[^\s@]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

/** Lower-cases and trims an email. */
export const normalizeEmail = (v: unknown): string => String(v ?? "").trim().toLowerCase();
/** Whether a value looks like an email address. */
export const isEmail = (v: unknown): boolean => { const e = normalizeEmail(v); return e.length <= 320 && EMAIL.test(e); };

/** Digits only, and the last 10 of them, so "+1 512 555 0100" and "512-555-0100" are the same number. */
export const normalizePhone = (v: unknown): string => { const d = String(v ?? "").replace(/\D/g, ""); return d.length > 10 ? d.slice(-10) : d; };
/** Whether a value has a phone number's digit count (7 to 15). */
export const isPhone = (v: unknown): boolean => { const d = String(v ?? "").replace(/\D/g, ""); return d.length >= 7 && d.length <= 15; };

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
/** SHA-256 of the normalised email or phone (prefixed with its kind), so the opt-out list never stores the value itself. */
export function hashSubject(kind: Kind, value: string): string {
  return sha(`${kind}:${kind === "email" ? normalizeEmail(value) : normalizePhone(value)}`);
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

/** The fingerprints and a combined label for whatever was given. */
export function subjects(p: { email?: string | null; phone?: string | null }): { hashes: string[]; masked: string; items: { kind: Kind; hash: string; masked: string }[] } {
  const items: { kind: Kind; hash: string; masked: string }[] = [];
  if (p.email && isEmail(p.email)) items.push({ kind: "email", hash: hashSubject("email", p.email), masked: maskEmail(p.email) });
  if (p.phone && isPhone(p.phone)) items.push({ kind: "phone", hash: hashSubject("phone", p.phone), masked: maskPhone(p.phone) });
  return { hashes: items.map((i) => i.hash), masked: items.map((i) => i.masked).join(" · "), items };
}
