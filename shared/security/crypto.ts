/**
 * Encryption helpers. AES-256-GCM with a separate master key per purpose (MFA secrets, provider keys in the vault,
 * business OAuth tokens, call recordings/texts/ad images with a per-business HKDF-derived key). Every value carries a
 * version prefix, and `aad` binds a ciphertext to the record it belongs to so it can't be moved to another one. Also
 * opaque random tokens and their SHA-256 hashes (we store only the hash).
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from "node:crypto";

function mfaKey(): Buffer {
  const k = process.env.MFA_ENCRYPTION_KEY;
  if (!k) throw new Error("MFA_ENCRYPTION_KEY is not set");
  const key = Buffer.from(k, "base64");
  if (key.length !== 32) throw new Error("MFA_ENCRYPTION_KEY must be 32 bytes, base64");
  return key;
}

function vaultKey(): Buffer {
  const k = process.env.VAULT_ENCRYPTION_KEY;
  if (!k) throw new Error("VAULT_ENCRYPTION_KEY is not set");
  const key = Buffer.from(k, "base64");
  if (key.length !== 32) throw new Error("VAULT_ENCRYPTION_KEY must be 32 bytes, base64");
  return key;
}

function connectionsKey(): Buffer {
  const k = process.env.CONNECTIONS_ENCRYPTION_KEY;
  if (!k) throw new Error("CONNECTIONS_ENCRYPTION_KEY is not set");
  const key = Buffer.from(k, "base64");
  if (key.length !== 32) throw new Error("CONNECTIONS_ENCRYPTION_KEY must be 32 bytes, base64");
  return key;
}

/**
 * AES-256-GCM. Output: v1.<iv>.<ciphertext>.<tag>, base64url parts. `aad` binds the ciphertext to where it is stored
 * (e.g. business + provider), so a value copied anywhere else fails to decrypt.
 */
export function encryptSecret(plain: string, key: Buffer = mfaKey(), aad?: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  if (aad) c.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), ct.toString("base64url"), c.getAuthTag().toString("base64url")].join(".");
}

/** Opens a value made by encryptSecret with the same key and aad. Throws on tampering or a wrong key. */
export function decryptSecret(enc: string, key: Buffer = mfaKey(), aad?: string): string {
  const [v, iv, ct, tag] = enc.split(".");
  if (v !== "v1" || !iv || !ct || !tag) throw new Error("Unrecognised secret format");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  if (aad) d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
}

/** 256-bit random token for cookies and invitations. Only its hash is stored. */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/** SHA-256 hex of a token. The database stores only this, never the token. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Provider API keys use their own key, so a leaked MFA key never opens the vault and the reverse. */
export const encryptVault = (plain: string) => encryptSecret(plain, vaultKey());
/** Opens a provider key from the vault. Server-only; never send the result to a browser. */
export const decryptVault = (enc: string) => decryptSecret(enc, vaultKey());
/**
 * The platform's own partner sign-ins (OAuth tokens from "Sign in with <partner>" on the console) use the vault key, bound
 * by `aad` to the partner and column, so a ciphertext moved to another partner or from the refresh to the access column
 * doesn't open.
 */
export const encryptVaultBound = (plain: string, aad: string) => encryptSecret(plain, vaultKey(), aad);
/** Opens a platform sign-in token. Server-only; never send the result to a browser. */
export const decryptVaultBound = (enc: string, aad: string) => decryptSecret(enc, vaultKey(), aad);
/** Businesses' own account tokens (OAuth) use a third key, bound by `aad` to the business and provider they belong to. */
export const encryptConnection = (plain: string, aad: string) => encryptSecret(plain, connectionsKey(), aad);
/** Opens a business's OAuth token. `aad` must match the business and provider it was stored for. */
export const decryptConnection = (enc: string, aad: string) => decryptSecret(enc, connectionsKey(), aad);

/**
 * True when RECORDINGS_ENCRYPTION_KEY is set and is 32 bytes. Business files (ad images, research media, recordings)
 * can't be stored without it, so uploads check this first and refuse plainly instead of failing with a blank error.
 */
export function recordingsKeyReady(): boolean {
  const k = process.env.RECORDINGS_ENCRYPTION_KEY;
  return !!k && Buffer.from(k, "base64").length === 32;
}

/**
 * Call recordings and transcripts (and texts): a fourth master key, with a separate key per business derived from it
 * (HKDF-SHA256), so one business's key never opens another's. `aad` binds each value to its business and record.
 */
function recordingsKey(tenantId: string): Buffer {
  const k = process.env.RECORDINGS_ENCRYPTION_KEY;
  if (!k) throw new Error("RECORDINGS_ENCRYPTION_KEY is not set");
  const master = Buffer.from(k, "base64");
  if (master.length !== 32) throw new Error("RECORDINGS_ENCRYPTION_KEY must be 32 bytes, base64");
  return Buffer.from(hkdfSync("sha256", master, Buffer.from("proveandlaunch-recordings-v1"), Buffer.from(`tenant:${tenantId}`), 32));
}
/** Encrypts text (a transcript or text message) with the business's own derived key, bound to the record. */
export const encryptForTenant = (plain: string, tenantId: string, aad: string) => encryptSecret(plain, recordingsKey(tenantId), `${tenantId}:${aad}`);
/** Opens text made by encryptForTenant for the same business and record. */
export const decryptForTenant = (enc: string, tenantId: string, aad: string) => decryptSecret(enc, recordingsKey(tenantId), `${tenantId}:${aad}`);

/** Binary AES-256-GCM: 0x01 | iv (12) | tag (16) | ciphertext. */
export function encryptBytes(plain: Uint8Array, key: Buffer, aad: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([Buffer.from([1]), iv, c.getAuthTag(), ct]);
}
/** Opens bytes made by encryptBytes with the same key and aad. Throws on tampering. */
export function decryptBytes(enc: Uint8Array, key: Buffer, aad: string): Buffer {
  const b = Buffer.from(enc);
  if (b.length < 29 || b[0] !== 1) throw new Error("Unrecognised ciphertext format");
  const d = createDecipheriv("aes-256-gcm", key, b.subarray(1, 13));
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(b.subarray(13, 29));
  return Buffer.concat([d.update(b.subarray(29)), d.final()]);
}
/** Encrypts a call recording with the business's own key, bound to the call. */
export const encryptRecording = (bytes: Uint8Array, tenantId: string, callId: string) => encryptBytes(bytes, recordingsKey(tenantId), `${tenantId}:${callId}:recording`);
/** Opens a call recording made by encryptRecording. */
export const decryptRecording = (enc: Uint8Array, tenantId: string, callId: string) => decryptBytes(enc, recordingsKey(tenantId), `${tenantId}:${callId}:recording`);
/** Ad images businesses upload for research: the business's own key, bound to the image's id. */
export const encryptAdImage = (bytes: Uint8Array, tenantId: string, assetId: string) => encryptBytes(bytes, recordingsKey(tenantId), `${tenantId}:${assetId}:ad-image`);
/** Opens an ad image made by encryptAdImage. */
export const decryptAdImage = (enc: Uint8Array, tenantId: string, assetId: string) => decryptBytes(enc, recordingsKey(tenantId), `${tenantId}:${assetId}:ad-image`);
/** One 8 MB part of a research media file (image, video or sound): the business's own key, bound to the file and part. */
export const encryptMediaPart = (bytes: Uint8Array, tenantId: string, assetId: string, n: number) => encryptBytes(bytes, recordingsKey(tenantId), `${tenantId}:${assetId}:${n}:media`);
/** Opens a part made by encryptMediaPart. Throws if it was changed or belongs to another file, part or business. */
export const decryptMediaPart = (enc: Uint8Array, tenantId: string, assetId: string, n: number) => decryptBytes(enc, recordingsKey(tenantId), `${tenantId}:${assetId}:${n}:media`);
/** ID-check papers a business sends (migration 0098): the business's own key, bound to the business and the paper's id. */
export const encryptKycPaper = (bytes: Uint8Array, tenantId: string, docId: string) => encryptBytes(bytes, recordingsKey(tenantId), `${tenantId}:${docId}:kyc`);
/** Opens a paper made by encryptKycPaper. Throws if it was changed or belongs to another paper or business. */
export const decryptKycPaper = (enc: Uint8Array, tenantId: string, docId: string) => decryptBytes(enc, recordingsKey(tenantId), `${tenantId}:${docId}:kyc`);
/** A voice SMS recording a business uploads (migration 0101): the business's own key, bound to the business and clip. */
export const encryptVoiceClip = (bytes: Uint8Array, tenantId: string, clipId: string) => encryptBytes(bytes, recordingsKey(tenantId), `${tenantId}:${clipId}:voice`);
/** Opens a clip made by encryptVoiceClip. Throws if it was changed or belongs to another clip or business. */
export const decryptVoiceClip = (enc: Uint8Array, tenantId: string, clipId: string) => decryptBytes(enc, recordingsKey(tenantId), `${tenantId}:${clipId}:voice`);

/**
 * The token in one newsletter email's open, click and unsubscribe links (BetaSMS spec 5b): an HMAC of the recipient's
 * row id under a key derived from the vault key, 43 base64url characters. The same row always gets the same token, so
 * an email the provider took while our call timed out still carries a token we know (finding S-306); only its SHA-256
 * is stored, and without the vault key nobody can make one for another row.
 */
export function newsletterToken(recipientId: string): string {
  const key = Buffer.from(hkdfSync("sha256", vaultKey(), Buffer.alloc(0), "newsletter-links", 32));
  return createHmac("sha256", key).update(`nl:${recipientId}`).digest("base64url");
}
