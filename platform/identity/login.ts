/**
 * Sign-in: password check, lockout, MFA (TOTP or recovery code), first-time MFA setup and forced password change.
 * Every outcome writes to the audit log; failed attempts count toward the lockout in
 * ../../shared/security/rate-limit.ts.
 */

import "server-only";
import { actAs, actAsPlatform, withAnonymous, withPlatform, withTenant } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { checkLock, recordAttempt } from "@/shared/security/rate-limit";
import { randomInt } from "node:crypto";
import { decryptSecret, encryptSecret, hashToken } from "@/shared/security/crypto";
import { hashPassword, validateNewPassword, verifyPassword } from "./passwords";
import { createSession, isLive, lookupToken, MFA_REQUIRED, revokeSession } from "./sessions";
import { newTotpSecret, otpauthUrl, verifyTotp } from "./totp";
import type { Role } from "./permissions";

/** A temporary password (a login someone made for them) must be replaced before the person gets a session. */
export type PasswordChangeRequired = { status: "password_change_required"; pendingToken: string; recoveryCodes?: string[] };

/** Signed in, MFA needed (or needs setting up), password change required, or refused. */
export type SignInResult =
  | { status: "ok"; token: string; expiresAt: Date; role: Role; previousLogin: Date | null }
  | { status: "mfa_required" | "mfa_setup_required"; pendingToken: string }
  | PasswordChangeRequired
  | { status: "invalid" }
  | { status: "temp_expired" }
  | { status: "locked"; until: Date }
  | { status: "suspended" };

/** Signed in (with recovery codes on first setup), password change required, a wrong code, or the attempt expired. */
export type MfaResult =
  | { status: "ok"; token: string; expiresAt: Date; role: Role; previousLogin: Date | null; recoveryCodes?: string[] }
  | PasswordChangeRequired
  | { status: "invalid_code"; triesLeft?: number }
  | { status: "expired" }
  | { status: "locked"; until: Date };

type Meta = { ip: string; ua: string };

/** Design copy: "There were 3 codes that didn't match … It opens again in 15 minutes." */
export const MFA_CODE_LOCK = { max: 3, minutes: 15 } as const;
const RECOVERY_COUNT = 8;

let dummyHash: Promise<string> | null = null;
/** Verify against a fixed hash when the email is unknown, so timing doesn't reveal which emails exist. */
function dummy() { return (dummyHash ??= hashPassword("not-a-real-password-" + Math.random())); }

type LoginRow = {
  id: string; tenant_id: string | null; role: Role; name: string; password_hash: string; mfa_enabled: boolean;
  status: string; tenant_status: string | null; locked_until: Date | null; tenant_require_mfa: boolean;
  email: string; must_change_password: boolean; temp_password_expires_at: Date | null;
};

/**
 * `audience` is the page the person used: platform staff sign in only on the staff page and everyone else
 * only on the business page. The wrong page gets the same answer as a wrong password.
 * `onlyTenant` is set on a business's own address (white-label): only that business's people get in there, and
 * anyone else (another business, platform staff) gets the same answer as a wrong password.
 */
export async function signIn(input: { email: string; password: string; ip: string; ua: string; audience?: "staff" | "business"; onlyTenant?: string }): Promise<SignInResult> {
  const email = input.email.trim().toLowerCase().slice(0, 320);
  const lock = await checkLock(email, input.ip);
  if (lock.locked) return { status: "locked", until: lock.until! };

  const r = await withAnonymous((q) => q.query<LoginRow>("select * from identity.login_lookup($1)", [email]));
  const u = r.rows[0];
  const ok = u ? await verifyPassword(u.password_hash, input.password) : (await verifyPassword(await dummy(), input.password), false);
  const wrongPage = u && ((input.audience && (input.audience === "staff") !== (u.role === "super_admin")) || (input.onlyTenant && u.tenant_id !== input.onlyTenant));
  if (!u || !ok || u.status !== "active" || wrongPage) {
    await recordAttempt(email, input.ip, false);
    return { status: "invalid" };
  }
  if (u.locked_until && new Date(u.locked_until).getTime() > Date.now()) return { status: "locked", until: new Date(u.locked_until) };
  if (u.role !== "super_admin" && u.tenant_status !== "active") return { status: "suspended" };
  // Only someone who knows the temporary password learns that it has expired.
  if (u.must_change_password && !(u.temp_password_expires_at && new Date(u.temp_password_expires_at).getTime() > Date.now())) return { status: "temp_expired" };

  const meta = { ip: input.ip, userAgent: input.ua };
  if (u.mfa_enabled || MFA_REQUIRED.includes(u.role) || u.tenant_require_mfa) {
    // A test account the database owner exempted until a set time (migration 0077) skips two-step; the app can't set it.
    if (await mfaExempt(u.id)) return finish(u.id, u.role, u.email, meta, "password_mfa_exempt", u.must_change_password);
    const pending = await createSession(u.id, { ...meta, mfaPassed: false, pending: true });
    return { status: u.mfa_enabled ? "mfa_required" : "mfa_setup_required", pendingToken: pending.token };
  }
  return finish(u.id, u.role, u.email, meta, "password", u.must_change_password);
}

/**
 * The last step of every sign-in. A person with a temporary password gets a short, fully verified pending session instead,
 * which only completePasswordChange accepts (getSession refuses it while the temporary password stands).
 */
async function finish(userId: string, role: Role, email: string, meta: { ip: string; userAgent: string }, how = "password", mustChange = false) {
  if (mustChange) {
    const pending = await createSession(userId, { ...meta, mfaPassed: true, pending: true });
    return { status: "password_change_required" as const, pendingToken: pending.token };
  }
  const previous = (await withAnonymous((q) => q.query<{ t: Date | null }>("select identity.last_login($1) t", [userId]))).rows[0].t;
  const s = await createSession(userId, { ...meta, mfaPassed: true });
  await recordAttempt(email, meta.ip, true);
  await withAnonymous((q) => q.query("select identity.mark_login($1)", [userId]));
  // "Every sign-in is logged."
  const entry = { action: "auth.signed_in", ip: meta.ip, userAgent: meta.userAgent, metadata: { method: how } };
  if (role === "super_admin") await withPlatform({ userId }, (q) => audit(q, entry));
  else {
    const t = (await withAnonymous((q) => q.query<{ tenant_id: string }>("select tenant_id from identity.login_lookup($1)", [email]))).rows[0]?.tenant_id;
    if (t) await withTenant({ tenantId: t, userId, role }, (q) => audit(q, entry));
  }
  return { status: "ok" as const, token: s.token, expiresAt: s.expiresAt, role, previousLogin: previous };
}

/** Whether the database owner has exempted this one account from two-step until a time still in the future. */
async function mfaExempt(userId: string): Promise<boolean> {
  return (await withAnonymous((q) => q.query<{ ok: boolean }>("select identity.mfa_exempt($1) ok", [userId]))).rows[0]?.ok === true;
}

async function mfaState(userId: string) {
  const r = await withAnonymous((q) =>
    q.query<{ mfa_secret_enc: string | null; mfa_enabled: boolean; mfa_last_step: string }>(
      "select * from identity.mfa_state($1)", [userId]));
  return r.rows[0];
}

/** Starts (or restarts) enrolment for a user who doesn't have MFA on yet. */
export async function beginMfaEnrollment(userId: string, account = "Prove and Launch account") {
  const secret = newTotpSecret();
  const r = await withAnonymous((q) =>
    q.query<{ ok: boolean }>("select identity.set_mfa_secret($1, $2) ok", [userId, encryptSecret(secret)]));
  if (!r.rows[0].ok) throw new Error("MFA is already on for this account");
  return { secret, otpauthUrl: otpauthUrl(secret, account) };
}

/** Checks a code against the stored secret and spends its time step. Shared by enrolment and sign-in. */
async function checkCode(pendingToken: string, code: string, meta: Meta, wantEnabled: boolean): Promise<MfaResult> {
  const s = await lookupToken(pendingToken);
  if (!s || !isLive(s) || s.mfa_passed || s.user_status !== "active" || s.mfa_enabled !== wantEnabled) {
    return { status: "expired" };
  }
  const lock = await checkLock(s.email, meta.ip);
  if (lock.locked) return { status: "locked", until: lock.until! };

  const st = await mfaState(s.user_id);
  const step = st?.mfa_secret_enc
    ? verifyTotp(decryptSecret(st.mfa_secret_enc), code.replace(/\s+/g, ""), Date.now(), Number(st.mfa_last_step))
    : null;
  const spent = step !== null && (await withAnonymous((q) =>
    q.query<{ ok: boolean }>("select identity.use_mfa_step($1, $2) ok", [s.user_id, step]))).rows[0].ok;
  if (!spent) return codeFailed(s.session_id, s.email, meta);
  // New token after the second factor: the pending token can't be replayed (no session fixation).
  await revokeSession(pendingToken);
  const out = await finish(s.user_id, s.role, s.email, { ip: meta.ip, userAgent: meta.ua }, wantEnabled ? "password + code" : "password + new code", s.must_change_password);
  return wantEnabled ? out : { ...out, recoveryCodes: await newRecoveryCodes(s.user_id) };
}

async function codeFailed(sessionId: string, email: string, meta: Meta): Promise<MfaResult> {
  await recordAttempt(email, meta.ip, false);
  const r = await withAnonymous((q) =>
    q.query<{ failures: number; locked_until: Date | null }>("select * from identity.code_failed($1, $2, $3)",
      [sessionId, MFA_CODE_LOCK.max, MFA_CODE_LOCK.minutes]));
  const { failures, locked_until } = r.rows[0];
  if (locked_until) return { status: "locked", until: new Date(locked_until) };
  return { status: "invalid_code", triesLeft: MFA_CODE_LOCK.max - failures };
}

const RC_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
function normaliseRecovery(code: string) {
  const c = code.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : null;
}

/** Makes 8 fresh one-time codes, stores only their hashes, and returns them to show once. */
export async function newRecoveryCodes(userId: string): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_COUNT }, () => {
    const raw = Array.from({ length: 8 }, () => RC_ALPHABET[randomInt(RC_ALPHABET.length)]).join("");
    return `${raw.slice(0, 4)}-${raw.slice(4)}`;
  });
  await withAnonymous((q) => q.query("select identity.replace_recovery_codes($1, $2)", [userId, codes.map(hashToken)]));
  return codes;
}

/** Signs in with a recovery code instead of the authenticator app. Each code works once. */
export async function useRecoveryCode(pendingToken: string, code: string, meta: Meta): Promise<MfaResult> {
  const s = await lookupToken(pendingToken);
  if (!s || !isLive(s) || s.mfa_passed || s.user_status !== "active" || !s.mfa_enabled) return { status: "expired" };
  const lock = await checkLock(s.email, meta.ip);
  if (lock.locked) return { status: "locked", until: lock.until! };
  const norm = normaliseRecovery(code);
  const ok = norm !== null && (await withAnonymous((q) =>
    q.query<{ ok: boolean }>("select identity.use_recovery_code($1, $2) ok", [s.user_id, hashToken(norm)]))).rows[0].ok;
  if (!ok) return codeFailed(s.session_id, s.email, meta);
  await revokeSession(pendingToken);
  return finish(s.user_id, s.role, s.email, { ip: meta.ip, userAgent: meta.ua }, "password + recovery code", s.must_change_password);
}

/** Finishes enrolment with the first code from the authenticator app. */
export function confirmMfa(userId: string, pendingToken: string, code: string, meta: Meta = { ip: "unknown", ua: "" }) {
  return lookupToken(pendingToken).then((s) =>
    s && s.user_id === userId ? checkCode(pendingToken, code, meta, false) : ({ status: "expired" } as const));
}

/** Finishes sign-in with a TOTP or recovery code for a pending (password-checked) attempt. */
export function completeMfa(pendingToken: string, code: string, meta: Meta): Promise<MfaResult> {
  return checkCode(pendingToken, code, meta, true);
}

/** Signed in with the new password, a problem with it, or the attempt expired. */
export type PasswordChangeResult =
  | { status: "ok"; token: string; expiresAt: Date; role: Role; previousLogin: Date | null }
  | { status: "invalid"; error: string }
  | { status: "expired" };

/**
 * First sign-in with a temporary password: the person chooses their own (same rules as everywhere: 12+ characters, not
 * breached, and not the temporary one). Every session ends, the change is audited, and they get a fresh session.
 */
export async function completePasswordChange(pendingToken: string, newPassword: string, meta: Meta): Promise<PasswordChangeResult> {
  const s = await lookupToken(pendingToken);
  if (!s || !isLive(s) || !s.mfa_passed || !s.must_change_password || s.user_status !== "active") return { status: "expired" };
  if (s.role !== "super_admin" && s.tenant_status !== "active") return { status: "expired" };
  const password = String(newPassword ?? "");
  const problems = await validateNewPassword(password);
  if (problems.length) return { status: "invalid", error: problems[0].endsWith(".") ? problems[0] : problems[0] + "." };
  const current = (await withAnonymous((q) => q.query<{ password_hash: string }>("select password_hash from identity.login_lookup($1)", [s.email]))).rows[0];
  if (current && (await verifyPassword(current.password_hash, password))) return { status: "invalid", error: "Choose a password that’s different from the temporary one." };

  const hash = await hashPassword(password);
  const done = await withAnonymous(async (q) => {
    const r = (await q.query<{ user_id: string; tenant_id: string | null; role: Role }>("select * from identity.finish_password_change($1, $2)", [s.session_id, hash])).rows[0];
    if (!r) return null;
    const entry = { action: "auth.password_changed", targetType: "user", targetId: r.user_id, ip: meta.ip, userAgent: meta.ua, metadata: { reason: "temporary password replaced at first sign-in" } };
    if (r.role === "super_admin") await actAsPlatform(q, r.user_id);
    else await actAs(q, { tenantId: r.tenant_id!, userId: r.user_id, role: r.role as Exclude<Role, "super_admin"> });
    await audit(q, entry);
    return r;
  });
  if (!done) return { status: "expired" };
  const out = await finish(s.user_id, s.role, s.email, { ip: meta.ip, userAgent: meta.ua }, "password + new password");
  return out.status === "ok" ? out : { status: "expired" };
}
