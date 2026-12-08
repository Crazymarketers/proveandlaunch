/**
 * TOTP (RFC 6238) for MFA: secrets, codes, verification with a one-step window, and the otpauth:// URL for QR codes.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** TOTP parameters: 30-second steps, 6 digits, one step of clock drift either way. */
export const TOTP = { stepSeconds: 30, digits: 6, window: 1 } as const;

/** RFC 4648 base32 without padding, as authenticator apps expect. */
export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Decodes base32, ignoring padding, spaces and case. */
export function base32Decode(s: string): Buffer {
  const clean = s.replace(/=+$/, "").replace(/\s+/g, "").toUpperCase();
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error("Invalid base32");
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

/** A new random 160-bit TOTP secret, base32-encoded. Store it encrypted. */
export function newTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

function hotp(key: Buffer, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac("sha1", key).update(msg).digest();
  const o = h[h.length - 1] & 0xf;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** TOTP.digits).padStart(TOTP.digits, "0");
}

/** The 6-digit code for a secret at a moment in time. */
export function totpAt(secret: string, ms: number): string {
  return hotp(base32Decode(secret), Math.floor(ms / 1000 / TOTP.stepSeconds));
}

/** Returns the matched step, or null. Steps at or before lastStep are refused, so a code works once. */
export function verifyTotp(secret: string, code: string, nowMs = Date.now(), lastStep = 0): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const key = base32Decode(secret);
  const now = Math.floor(nowMs / 1000 / TOTP.stepSeconds);
  for (let s = now - TOTP.window; s <= now + TOTP.window; s++) {
    if (s <= lastStep) continue;
    if (timingSafeEqual(Buffer.from(hotp(key, s)), Buffer.from(code))) return s;
  }
  return null;
}

/** The otpauth:// URL an authenticator app scans as a QR code. */
export function otpauthUrl(secret: string, account: string, issuer = "Prove and Launch"): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
