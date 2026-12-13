/**
 * Credentials the SMS gateway hands out: SMPP passwords and HTTP API keys. Kept apart from the commands so the
 * formats (which customers' software depends on) are in one place and tested on their own.
 */
import { randomBytes, randomInt } from "node:crypto";
import { hashToken } from "@/shared/security/crypto";

/**
 * SMPP 3.4 allows at most 8 password characters (a 9-octet C-string with its terminator), so the password is 8 random
 * characters from 56 that are easy to read aloud (no 0/O, 1/l/I). About 46 bits (8 × log2 56): enough because a login also needs an
 * allowed IP range, is locked after 5 failures and the stored hash is Argon2id.
 */
const SMPP_ALPHABET = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** A new SMPP password (shown once, never stored in plain text). */
export function newSmppPassword(): string {
  return Array.from({ length: 8 }, () => SMPP_ALPHABET[randomInt(SMPP_ALPHABET.length)]).join("");
}

/** A new SMPP system_id: "pl" and 8 random lower-case letters or digits (the column allows 4 to 15). */
export function newSystemId(): string {
  const a = "abcdefghijkmnpqrstuvwxyz23456789";
  return "pl" + Array.from({ length: 8 }, () => a[randomInt(a.length)]).join("");
}

/** The parts of an API key: what is shown once, and what is stored (the prefix to find it, the hash to check it). */
export type NewApiKey = { key: string; prefix: string; secretHash: string };

/**
 * An API key: pl_<mode>_<prefix>_<secret>. The prefix (10 characters) finds the row; the secret (32 bytes, base64url)
 * is checked against its SHA-256. Only the hash is stored, so a database leak gives no usable key.
 */
export function newApiKey(mode: "live" | "test"): NewApiKey {
  const a = "abcdefghijkmnpqrstuvwxyz23456789";
  const prefix = Array.from({ length: 10 }, () => a[randomInt(a.length)]).join("");
  const secret = randomBytes(32).toString("base64url");
  return { key: `pl_${mode}_${prefix}_${secret}`, prefix, secretHash: hashToken(secret) };
}

/** Splits a presented key into prefix and secret, or null if it isn't one of ours (the gateway does the same). */
export function parseApiKey(key: string): { mode: "live" | "test"; prefix: string; secret: string } | null {
  const m = /^pl_(live|test)_([a-z0-9]{10})_([A-Za-z0-9_-]{43})$/.exec(key);
  return m ? { mode: m[1] as "live" | "test", prefix: m[2], secret: m[3] } : null;
}
