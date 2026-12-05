/**
 * Constant-time HMAC verification for incoming webhooks, with an optional replay window.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Checks a hex HMAC-SHA256 signature in constant time. With a timestamp (unix seconds) the signed payload is
 * "<timestamp>.<raw body>" and anything outside the tolerance (default 300 s, either way) is refused, so an old
 * request can't be replayed.
 */
export function hmacSha256Verify(raw: string, signatureHex: string | null, secret: string, timestamp?: string | null, toleranceSec = 300, nowMs = Date.now()): boolean {
  if (!signatureHex || !secret || !/^[0-9a-f]{64}$/i.test(signatureHex)) return false;
  let payload = raw;
  if (timestamp !== undefined) {
    if (!timestamp || !/^\d{9,11}$/.test(timestamp)) return false;
    if (Math.abs(nowMs / 1000 - Number(timestamp)) > toleranceSec) return false;
    payload = `${timestamp}.${raw}`;
  }
  const want = createHmac("sha256", secret).update(payload, "utf8").digest();
  const got = Buffer.from(signatureHex, "hex");
  return got.length === want.length && timingSafeEqual(got, want);
}
