/**
 * The sign-in steps shared by the staff page and the business page: password, then a code from the
 * authenticator app (or setting one up, or a recovery code). Each page's "use server" actions wrap these.
 */
import "server-only";
import { cookies } from "next/headers";
import QRCode from "qrcode";
import { z } from "zod";
import { signIn, completeMfa, confirmMfa, beginMfaEnrollment, completePasswordChange, useRecoveryCode as redeemRecoveryCode, type MfaResult } from "@/platform/identity/login";
import { lookupToken, SESSION } from "@/platform/identity/sessions";
import { requestMeta, setSessionCookie } from "@/shared/security/request-context";
import { brandForHost } from "@/platform/business/white-label";
import { whenWithTime, time } from "@/shared/format";

/**
 * Cookie that holds a half-finished sign-in (password checked, two-step code still owed). `__Host-` keeps it on
 * this host only, over HTTPS.
 */
export const PENDING = "__Host-mf_pending";

/**
 * Where the sign-in form is now, with any error per field: password, code, setting up the authenticator, recovery
 * code, new password, or done.
 */
export type Step =
  | { step: "pw"; e1?: string; e2?: string }
  | { step: "code"; e3?: string }
  | { step: "setup"; qr: string; secret: string; e3?: string }
  | { step: "rec"; e3?: string }
  | { step: "lock"; lockT: string }
  /** First sign-in with a temporary password: choose your own. Recovery codes from a just-finished MFA setup wait here. */
  | { step: "newpw"; e4?: string; recoveryCodes?: string[] }
  | { step: "done"; last: string; recoveryCodes?: string[] };

/**
 * Remembers the half-finished sign-in (after the password, before the code) in a short-lived HttpOnly, Secure,
 * SameSite=Strict cookie, so the code step can't be reached without the password step.
 */
export async function setPending(token: string) {
  (await cookies()).set(PENDING, token, { httpOnly: true, secure: true, sameSite: "strict", path: "/", maxAge: SESSION.pendingMinutes * 60 });
}
async function pending() { return (await cookies()).get(PENDING)?.value; }
async function clearPending() { (await cookies()).delete(PENDING); }

/**
 * Checks the email or username and password. The page passes its own email rule, so the staff page only takes staff
 * addresses. Wrong details and unknown people get the same message, so the form doesn't reveal who has an account.
 */
export async function passwordStep(audience: "staff" | "business", email: string, password: string, emailError: (em: string) => string | undefined): Promise<Step> {
  const em = z.string().trim().max(320).parse(String(email ?? ""));
  const e1 = emailError(em);
  const e2 = password ? undefined : "Enter your password.";
  if (e1 || e2) return { step: "pw", e1, e2 };
  const meta = await requestMeta();
  // On a business's own address only its own people sign in (see signIn's onlyTenant).
  const host = audience === "business" ? await brandForHost(meta.host) : null;
  const r = await signIn({ email: em, password: String(password).slice(0, 1024), ip: meta.ip, ua: meta.userAgent, audience, onlyTenant: host?.tenantId });
  switch (r.status) {
    case "invalid": return { step: "pw", e2: `That ${audience === "business" ? "login" : "email"} and password don’t match. Check them and try again.` };
    case "temp_expired": return { step: "pw", e2: "That temporary password has expired. Ask whoever made your login for a new one." };
    case "password_change_required": await setPending(r.pendingToken); return { step: "newpw" };
    case "locked": return { step: "pw", e2: `Sign-in is paused until ${time(r.until)} after several attempts. Try again then.` };
    case "suspended": return { step: "pw", e2: "This account’s business is suspended. Contact your administrator." };
    case "ok": await setSessionCookie(r.token, r.expiresAt); return { step: "done", last: lastText(r.previousLogin) };
    case "mfa_required": await setPending(r.pendingToken); return { step: "code" };
    case "mfa_setup_required": await setPending(r.pendingToken); return setupStep(r.pendingToken);
  }
}

/** Shows the QR code for a person who must turn on two-step sign-in before they get in. */
export async function setupStep(pendingToken: string): Promise<Step> {
  const s = await lookupToken(pendingToken);
  if (!s) return { step: "pw", e2: "That took too long, so we stopped for safety. Sign in again." };
  const { secret, otpauthUrl } = await beginMfaEnrollment(s.user_id, s.email);
  return { step: "setup", secret, qr: await QRCode.toString(otpauthUrl, { type: "svg", margin: 0, color: { dark: "#111111", light: "#ffffff" } }) };
}

/** Right after sign-up: the new owner's half-signed-in session goes straight to setting up the code. */
export async function resumeSetup(): Promise<Step | null> {
  const token = await pending();
  if (!token) return null;
  const s = await lookupToken(token);
  if (!s || s.mfa_passed || s.mfa_enabled || s.revoked_at || new Date(s.expires_at).getTime() < Date.now()) return null;
  return setupStep(token);
}

function lastText(d: Date | null) { return d ? `Last sign-in: ${whenWithTime(d).replace(/^Today/, "today")}.` : "This is your first sign-in."; }

async function afterCode(r: MfaResult, from: "code" | "setup" | "rec"): Promise<Step> {
  switch (r.status) {
    case "ok":
      await clearPending();
      await setSessionCookie(r.token, r.expiresAt);
      return { step: "done", last: lastText(r.previousLogin), recoveryCodes: r.recoveryCodes };
    case "password_change_required": await setPending(r.pendingToken); return { step: "newpw", recoveryCodes: r.recoveryCodes };
    case "locked": await clearPending(); return { step: "lock", lockT: time(r.until) };
    case "expired": await clearPending(); return { step: "pw", e2: "That took too long, so we stopped for safety. Sign in again." };
    case "invalid_code": {
      const left = r.triesLeft ?? 0;
      const e3 = from === "rec"
        ? `That recovery code didn’t work. ${left} ${left === 1 ? "try" : "tries"} left.`
        : `That code didn’t match. Check the app and try again; ${left} ${left === 1 ? "try" : "tries"} left.`;
      return from === "setup" ? { step: "code", e3 } : { step: from, e3 };
    }
  }
}

/** Checks the six-digit authenticator code (or confirms it while setting up two-step sign-in) and starts the session. */
export async function codeStep(code: string, enrolling: boolean): Promise<Step> {
  const c = String(code).replace(/\D/g, "");
  if (c.length !== 6) return enrolling ? { step: "code", e3: "Enter all 6 digits from your app." } : { step: "code", e3: "Enter all 6 digits from your app." };
  const token = await pending();
  if (!token) return { step: "pw", e2: "That took too long, so we stopped for safety. Sign in again." };
  const meta = await requestMeta();
  const m = { ip: meta.ip, ua: meta.userAgent };
  if (enrolling) {
    const s = await lookupToken(token);
    if (!s) return { step: "pw", e2: "That took too long, so we stopped for safety. Sign in again." };
    return afterCode(await confirmMfa(s.user_id, token, c, m), "setup");
  }
  return afterCode(await completeMfa(token, c, m), "code");
}

/** Signs in with a one-time recovery code when the authenticator is lost. The code is used up once accepted. */
export async function recoveryStep(code: string): Promise<Step> {
  if (!/^[a-z0-9]{4}-?[a-z0-9]{4}$/i.test(String(code).trim())) return { step: "rec", e3: "Enter 8 letters or numbers, like 4f7k-92mq." };
  const token = await pending();
  if (!token) return { step: "pw", e2: "That took too long, so we stopped for safety. Sign in again." };
  const meta = await requestMeta();
  return afterCode(await redeemRecoveryCode(token, code, { ip: meta.ip, ua: meta.userAgent }), "rec");
}

/** First sign-in with a temporary password. On success the person is signed in with a fresh session. */
export async function newPasswordStep(password: string): Promise<Step> {
  const pw = String(password ?? "").slice(0, 1024);
  if (pw.length < 12) return { step: "newpw", e4: "Use 12 characters or more. A short sentence works well." };
  const token = await pending();
  if (!token) return { step: "pw", e2: "That took too long, so we stopped for safety. Sign in again." };
  const meta = await requestMeta();
  const r = await completePasswordChange(token, pw, { ip: meta.ip, ua: meta.userAgent });
  if (r.status === "invalid") return { step: "newpw", e4: r.error };
  await clearPending();
  if (r.status === "expired") return { step: "pw", e2: "That took too long, so we stopped for safety. Sign in again with the temporary password." };
  await setSessionCookie(r.token, r.expiresAt);
  return { step: "done", last: "Your new password is saved. Use it next time." };
}
