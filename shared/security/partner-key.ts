/**
 * One rule for every partner key, token or client secret someone pastes in (super admin console, a business's own
 * email-sequence key, webhook signing secrets). Safe to import in the browser: it holds no secrets and no server code.
 *
 * Why a shared rule: partner keys vary a lot in length. A short Apollo key is about 22 characters, a TheirStack key is a
 * signed token of several hundred, and other providers issue longer JWTs still. An old 200-character limit refused real
 * TheirStack keys. Keys are stored encrypted in a `text` column with no length check, so the database never limited them.
 *
 * - Whitespace anywhere is removed, including line breaks a copy can add when a long key wraps, tabs, non-breaking
 *   spaces and invisible zero-width characters. No provider issues a key with whitespace in it.
 * - What's left must be 16 to 16,384 visible ASCII characters (`!` to `~`). The upper bound only stops abuse (a
 *   megabyte "key" filling the vault or a request header); it is far longer than any real key.
 * - Visible ASCII only means no control characters, so a key can never break the HTTP header it is sent in (ASVS 5.2).
 */
import { z } from "zod";

/** Shortest partner key accepted. */
export const MIN_PARTNER_KEY = 16;
/** Longest key accepted. Stops a huge paste filling the vault or a header; far longer than any real key. */
export const MAX_PARTNER_KEY = 16_384;

// \s covers spaces, tabs, line breaks and Unicode spaces (incl. U+00A0, U+2028); the rest are zero-width characters
// \s misses: zero-width space/joiners, word joiner and the byte-order mark some copies prepend.
const INVISIBLE = /[\s​-‍⁠﻿]+/g;
const VISIBLE_ASCII = /^[\x21-\x7E]+$/;

/** The pasted text with every space, line break and invisible character removed. Never logs or keeps the value. */
export function cleanPartnerKey(raw: string): string {
  return raw.replace(INVISIBLE, "");
}

/** Shown when the pasted key is too short to be a real one. */
export const KEY_TOO_SHORT = "That doesn’t look like a full key. Paste the whole key.";
/** Shown when the pasted key is longer than any key we accept. */
export const KEY_TOO_LONG = `That’s longer than any key we accept (${MAX_PARTNER_KEY.toLocaleString("en")} characters). Check you copied only the key.`;
/** Shown when the key has characters no key contains (so it can't break the HTTP header it is sent in). */
export const KEY_BAD_CHARS = "That key has characters a key can’t contain. Copy it again from the provider’s settings.";

/** Why a cleaned key would be refused, or null when it is acceptable. Same answer in the browser and on the server. */
export function partnerKeyProblem(clean: string): string | null {
  if (clean.length < MIN_PARTNER_KEY) return KEY_TOO_SHORT;
  if (clean.length > MAX_PARTNER_KEY) return KEY_TOO_LONG;
  if (!VISIBLE_ASCII.test(clean)) return KEY_BAD_CHARS;
  return null;
}

/**
 * Zod schema for a pasted partner key: cleans it, then checks it. Gives back the cleaned key, which is what gets
 * checked with the provider and encrypted. Raw input over 4x the limit is refused before cleaning, so a huge paste of
 * whitespace can't make the server do a lot of work.
 */
export const PartnerKey = z.string()
  .max(MAX_PARTNER_KEY * 4, KEY_TOO_LONG)
  .transform(cleanPartnerKey)
  .superRefine((v, ctx) => { const p = partnerKeyProblem(v); if (p) ctx.addIssue({ code: "custom", message: p }); });
