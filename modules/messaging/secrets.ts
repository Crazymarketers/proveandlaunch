/**
 * Credentials the SMS gateway hands out: SMPP passwords and HTTP API keys. Kept apart from the commands so the
 * formats (which customers' software depends on) are in one place and tested on their own.
 */
import { createHmac, randomBytes, randomInt } from "node:crypto";
import { isIP } from "node:net";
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

/**
 * A business's webhook signing secret: HMAC-SHA256 of the business and secret version under SMS_WEBHOOK_KEY, shown
 * as whsec_<base64url>. Derived, not stored, so the app (to show it once) and the gateway (to sign) agree without
 * either keeping it, and rotating is bumping the version. The gateway's WebhookSigner makes the same string.
 */
export function webhookSecret(key: Buffer, tenantId: string, version: number): string {
  return "whsec_" + createHmac("sha256", key).update(`sms-webhook:${tenantId}:${version}`).digest("base64url");
}

/**
 * Checks a webhook address before it is saved (the gateway checks the resolved address again before every post):
 * https only, no user name or password in it, a host name or a public IP address, port 443 or 1024 and up, at most
 * 500 characters. Returns the reason it can't be used, or null.
 */
export function webhookUrlProblem(raw: string): string | null {
  if (raw.length > 500) return "Use an address of at most 500 characters.";
  let u: URL;
  try { u = new URL(raw); } catch { return "Use a full address starting with https://."; }
  if (u.protocol !== "https:") return "Use an https:// address, so reports are encrypted on the way.";
  if (u.username || u.password) return "Leave the user name and password out of the address.";
  if (u.hash) return "Leave the # part out of the address.";
  const port = u.port ? Number(u.port) : 443;
  if (port !== 443 && port < 1024) return "Use port 443 or a port of 1024 or above.";
  // A trailing dot names the same host ("localhost."), so it is dropped before the checks (finding S-064).
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local") || !host.includes(".") && !host.includes(":"))
    return "Use a public address we can reach over the internet.";
  if (isIP(host) && !isPublicIp(host)) return "Use a public address we can reach over the internet.";
  return null;
}

/** Whether an IP literal is public (not private, loopback, link-local, carrier NAT, multicast or reserved). */
function isPublicIp(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) ||
      // Documentation ranges, as the gateway's PartnerAddress treats them.
      ip.startsWith("198.51.100.") || ip.startsWith("203.0.113.") || ip.startsWith("192.88.99."));
  }
  const v = ip.toLowerCase();
  // Global unicast only (2000::/3), and not the documentation or 6to4/Teredo tunnel ranges that can hide an IPv4 address.
  // 3fff::/20 is a second documentation range (RFC 9637); 2001:db8 may be written 2001:0db8.
  return /^[23][0-9a-f]{3}:/.test(v) && !/^2001:0?db8:/.test(v) && !v.startsWith("3fff:") && !v.startsWith("2002:") &&
    !/^2001:0{0,4}:/.test(v);
}
