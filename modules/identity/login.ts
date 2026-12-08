import "server-only";
import { withAnonymous, withPlatform, withTenant } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { checkLock, recordAttempt } from "@/shared/security/rate-limit";
import { randomInt } from "node:crypto";
import { decryptSecret, encryptSecret, hashToken } from "@/shared/security/crypto";
import { hashPassword, verifyPassword } from "./passwords";
import { createSession, isLive, lookupToken, MFA_REQUIRED, revokeSession } from "./sessions";
import { newTotpSecret, otpauthUrl, verifyTotp } from "./totp";
import { isPlatformRole, type Role } from "./permissions";

export type SignInResult =
  | { status: "ok"; token: string; expiresAt: Date; role: Role; previousLogin: Date | null }
  | { status: "mfa_required" | "mfa_setup_required"; pendingToken: string }
  | { status: "invalid" }
  | { status: "locked"; until: Date }
  | { status: "suspended" };

export type MfaResult =
  | { status: "ok"; token: string; expiresAt: Date; role: Role; previousLogin: Date | null; recoveryCodes?: string[] }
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
};

/**
 * `audience` is the page the person used: platform staff sign in only on the staff page and everyone else
 * only on the business page. The wrong page gets the same answer as a wrong password.
 */
export async function signIn(input: { email: string; password: string; ip: string; ua: string; audience?: "staff" | "business" }): Promise<SignInResult> {
  const email = input.email.trim().toLowerCase().slice(0, 320);
  const lock = await checkLock(email, input.ip);
  if (lock.locked) return { status: "locked", until: lock.until! };

  const r = await withAnonymous((q) => q.query<LoginRow>("select * from identity.login_lookup($1)", [email]));
  const u = r.rows[0];
  const ok = u ? await verifyPassword(u.password_hash, input.password) : (await verifyPassword(await dummy(), input.password), false);
  const wrongPage = u && input.audience && (input.audience === "staff") !== isPlatformRole(u.role);
  if (!u || !ok || u.status !== "active" || wrongPage) {
    await recordAttempt(email, input.ip, false);
    return { status: "invalid" };
  }
  if (u.locked_until && new Date(u.locked_until).getTime() > Date.now()) return { status: "locked", until: new Date(u.locked_until) };
  if (!isPlatformRole(u.role) && u.tenant_status !== "active") return { status: "suspended" };

  const meta = { ip: input.ip, userAgent: input.ua };
  if (u.mfa_enabled || MFA_REQUIRED.includes(u.role) || u.tenant_require_mfa) {
    const pending = await createSession(u.id, { ...meta, mfaPassed: false, pending: true });
    return { status: u.mfa_enabled ? "mfa_required" : "mfa_setup_required", pendingToken: pending.token };
  }
  return finish(u.id, u.role, email, meta);
}

async function finish(userId: string, role: Role, email: string, meta: { ip: string; userAgent: string }, how = "password") {
  const previous = (await withAnonymous((q) => q.query<{ t: Date | null }>("select identity.last_login($1) t", [userId]))).rows[0].t;
  const s = await createSession(userId, { ...meta, mfaPassed: true });
  await recordAttempt(email, meta.ip, true);
  await withAnonymous((q) => q.query("select identity.mark_login($1)", [userId]));
  // "Every sign-in is logged."
  const entry = { action: "auth.signed_in", ip: meta.ip, userAgent: meta.userAgent, metadata: { method: how } };
  if (isPlatformRole(role)) await withPlatform({ userId }, (q) => audit(q, entry));
  else {
    const t = (await withAnonymous((q) => q.query<{ tenant_id: string }>("select tenant_id from identity.login_lookup($1)", [email]))).rows[0]?.tenant_id;
    if (t) await withTenant({ tenantId: t, userId, role }, (q) => audit(q, entry));
  }
  return { status: "ok" as const, token: s.token, expiresAt: s.expiresAt, role, previousLogin: previous };
}

async function mfaState(userId: string) {
  const r = await withAnonymous((q) =>
    q.query<{ mfa_secret_enc: string | null; mfa_enabled: boolean; mfa_last_step: string }>(
      "select * from identity.mfa_state($1)", [userId]));
  return r.rows[0];
}

/** Starts (or restarts) enrolment for a user who doesn't have MFA on yet. */
export async function beginMfaEnrollment(userId: string, account = "ProveAndLaunch account") {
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
  const out = await finish(s.user_id, s.role, s.email, { ip: meta.ip, userAgent: meta.ua }, wantEnabled ? "password + code" : "password + new code");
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
  return finish(s.user_id, s.role, s.email, { ip: meta.ip, userAgent: meta.ua }, "password + recovery code");
}

/** Finishes enrolment with the first code from the authenticator app. */
export function confirmMfa(userId: string, pendingToken: string, code: string, meta: Meta = { ip: "unknown", ua: "" }) {
  return lookupToken(pendingToken).then((s) =>
    s && s.user_id === userId ? checkCode(pendingToken, code, meta, false) : ({ status: "expired" } as const));
}

export function completeMfa(pendingToken: string, code: string, meta: Meta): Promise<MfaResult> {
  return checkCode(pendingToken, code, meta, true);
}
