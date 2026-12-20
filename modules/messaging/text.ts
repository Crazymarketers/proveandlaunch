/**
 * SMS text rules the app needs before a campaign is sent: how many parts a text takes (to price it), the network of
 * a Nigerian number (for the per-network breakdown the owner wants shown before Send), number clean-up, and
 * encrypting a campaign's text so only the gateway (and the business) can read it. Each mirrors the gateway's own
 * code (sms/gateway text/SmsText.kt, text/Msisdn.kt, db/TenantCrypto.kt), and the tests check the same cases, so the
 * price shown is the price charged.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

// The part counter lives in parts.ts so the composer can show it in the browser; re-exported here for the server.
export { smsEncoding, smsParts } from "./parts";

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

/** The per-business key for SMS texts: HKDF-SHA256 of SMS_TEXT_KEY, salt proveandlaunch-sms-v1 (as TenantCrypto). */
function textKey(tenantId: string): Buffer {
  const k = process.env.SMS_TEXT_KEY;
  if (!k) throw new Error("SMS_TEXT_KEY is not set");
  const master = Buffer.from(k, "base64");
  if (master.length !== 32) throw new Error("SMS_TEXT_KEY must be 32 bytes, base64");
  return Buffer.from(hkdfSync("sha256", master, Buffer.from("proveandlaunch-sms-v1"), Buffer.from(`tenant:${tenantId}`), 32));
}

/** Encrypts a text for a business, bound to [ref] (`campaign:<id>` for a campaign), in the gateway's v1 format. */
export function encryptSmsText(tenantId: string, ref: string, text: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", textKey(tenantId), iv);
  c.setAAD(Buffer.from(`${tenantId}:sms:${ref}`));
  const ct = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), ct.toString("base64url"), c.getAuthTag().toString("base64url")].join(".");
}

/** Reads a text encrypted by [encryptSmsText] or the gateway. */
export function decryptSmsText(tenantId: string, ref: string, value: string): string {
  const [v, iv, ct, tag] = value.split(".");
  if (v !== "v1" || !iv || !ct || !tag) throw new Error("unrecognised text format");
  const d = createDecipheriv("aes-256-gcm", textKey(tenantId), Buffer.from(iv, "base64url"));
  d.setAAD(Buffer.from(`${tenantId}:sms:${ref}`));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
}
