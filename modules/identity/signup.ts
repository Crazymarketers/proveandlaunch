/**
 * Self-serve business sign-up: email code verification, then creating the business and its owner. Never reveals
 * whether an email already has an account (that address gets a different email instead of a code).
 */

import "server-only";
import { randomInt } from "node:crypto";
import { withAnonymous } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { hashToken, newToken } from "@/shared/security/crypto";
import { sendMail } from "@/shared/mail/mailer";
import { appUrl } from "@/shared/config";
import { hashPassword, validateNewPassword } from "./passwords";
import type { Products } from "./entitlements";
import type { RunIntake } from "./run-intake";

/** Self sign-up: an email code proves the address before the business exists. */
export const SIGNUP = { codeMinutes: 15, flowHours: 2, maxAttempts: 5, maxSends: 5, cooldownSeconds: 30, maxPerIpHour: 10, trialDays: 14 } as const;

/** A light shape check for an email address (and at most 320 characters). */
export const okEmail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e.trim()) && e.trim().length <= 320;

const newCode = () => String(randomInt(0, 1_000_000)).padStart(6, "0");
// The code is hashed with the browser's token, so a code is useless without the cookie it belongs to.
const codeHash = (token: string, code: string) => hashToken(`${token}:${code}`);

/** Code sent, rate limited, or field errors. */
export type StartResult =
  | { status: "code_sent"; token: string; mailFailed?: boolean }
  | { status: "limited" }
  | { status: "invalid"; errors: { name?: string; email?: string; password?: string } };

/** Starts a sign-up: validates the fields, hashes the password and emails a 6-digit code. */
export async function startSignup(input: { name: string; email: string; password: string; ip: string }): Promise<StartResult> {
  const name = String(input.name ?? "").trim().slice(0, 200);
  const email = String(input.email ?? "").trim().toLowerCase();
  const password = String(input.password ?? "");
  const errors: { name?: string; email?: string; password?: string } = {};
  if (!name) errors.name = "Enter your full name.";
  if (!okEmail(email)) errors.email = "Enter an email like name@business.com.";
  if (password.length < 12) errors.password = "Use 12 characters or more. A short sentence works well.";
  else {
    const problems = await validateNewPassword(password);
    if (problems.length) errors.password = problems[0].endsWith(".") ? problems[0] : problems[0] + ".";
  }
  if (Object.keys(errors).length) return { status: "invalid", errors };

  const token = newToken();
  const code = newCode();
  const hash = await hashPassword(password);
  const r = await withAnonymous((q) => q.query<{ s: string }>("select identity.signup_start($1,$2,$3,$4,$5,$6,$7,$8,$9) s", [
    email, name, hash, codeHash(token, code), hashToken(token), input.ip.slice(0, 100),
    SIGNUP.codeMinutes, SIGNUP.flowHours, SIGNUP.maxPerIpHour,
  ]));
  const s = r.rows[0].s as "ok" | "exists" | "limited";
  if (s === "limited") return { status: s };
  // An address that already has an account looks exactly like a new one here (ASVS 2.x enumeration); its owner is
  // emailed "you already have an account" instead of a code, and no code will ever verify.
  if (s === "exists") {
    if (!(await mailExisting(email).then(() => true, logMailFailure))) return { status: "code_sent", token, mailFailed: true };
    return { status: "code_sent", token };
  }
  // The account is started either way; when the code couldn't be emailed, the page says so and offers a new code.
  if (!(await mailCode(email, code).then(() => true, logMailFailure))) return { status: "code_sent", token, mailFailed: true };
  return { status: "code_sent", token };
}

const logMailFailure = (e: Error) => { console.error(JSON.stringify({ level: "error", msg: "sign-up code email not sent", error: e.message.slice(0, 200) })); return false; };

function mailExisting(email: string) {
  return sendMail({ to: email, template: "account_exists", data: { signInUrl: `${appUrl()}/sign-in`, resetUrl: `${appUrl()}/sign-in` } });
}

function mailCode(email: string, code: string) {
  return sendMail({ to: email, template: "signup_code", data: { code, minutes: SIGNUP.codeMinutes } });
}

/** Where a sign-up is (verified, completed, still live), from the browser's token. Null for unknown tokens. */
export async function signupState(token: string | undefined) {
  if (!token || token.length > 200) return null;
  const r = await withAnonymous((q) => q.query<{ id: string; email: string; name: string; verified: boolean; completed: boolean; live: boolean }>(
    "select * from identity.signup_check($1)", [hashToken(token)]));
  const s = r.rows[0];
  return s && s.live && !s.completed ? s : null;
}

/** Outcome of checking a sign-up code. */
export type VerifyResult = "ok" | "wrong" | "locked" | "expired" | "gone" | "invalid";
/** Checks the 6-digit code for this browser's sign-up. Too many wrong codes lock it. */
export async function verifySignupCode(token: string, code: string): Promise<VerifyResult> {
  const c = String(code ?? "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(c) || !token || token.length > 200) return "invalid";
  const r = await withAnonymous((q) => q.query<{ s: VerifyResult }>("select identity.signup_verify($1,$2,$3) s",
    [hashToken(token), codeHash(token, c), SIGNUP.maxAttempts]));
  return r.rows[0].s;
}

/** Outcome of asking for a new code. */
export type ResendResult = "ok" | "wait" | "limit" | "gone" | "verified" | "mail_failed";
/** Sends a fresh code, with a wait between codes and a daily limit. */
export async function resendSignupCode(token: string): Promise<ResendResult> {
  if (!token || token.length > 200) return "gone";
  const code = newCode();
  const r = await withAnonymous((q) => q.query<{ s: ResendResult }>("select identity.signup_newcode($1,$2,$3,$4,$5) s",
    [hashToken(token), codeHash(token, code), SIGNUP.codeMinutes, SIGNUP.maxSends, SIGNUP.cooldownSeconds]));
  const s = r.rows[0].s;
  if (s === "ok") {
    const st = await signupState(token);
    const existing = (await withAnonymous((q) => q.query<{ e: boolean }>("select identity.signup_is_existing($1) e", [hashToken(token)]))).rows[0].e;
    const send = existing ? () => mailExisting(st!.email) : () => mailCode(st!.email, code);
    if (st && !(await send().then(() => true, logMailFailure))) return "mail_failed";
  }
  return s;
}

/** The business and owner that were created, or why not. */
export type CreatedBusiness =
  | { status: "ok"; tenantId: string; userId: string; email: string; invitationId: string | null; inviteToken: string | null }
  | { status: "gone" | "name_taken" | "email_taken" };

/**
 * Turns a verified sign-up into a business and its owner, inside the caller's transaction (no context yet;
 * the security-definer function does the inserts). The caller then acts as the owner to finish setting up.
 */
export async function createBusinessFromSignup(q: Queryable, token: string, b: { business: string; slug: string; industry: string; teamSize: string; inviteEmail: string | null;
  products: Products; runIntake: RunIntake | null }): Promise<CreatedBusiness> {
  const inviteToken = b.inviteEmail ? newToken() : null;
  // The products chosen on "What are you here for?" are switched on as the business is created (migration 0068).
  const r = await q.query<{ status: string; tenant_id: string | null; user_id: string | null; invitation_id: string | null }>(
    "select * from identity.signup_complete($1,$2,$3,$4,$5,'starter',null,1,$6,$7,$8,$9)",
    [hashToken(token), b.business, b.slug, b.industry, b.teamSize, b.inviteEmail, inviteToken ? hashToken(inviteToken) : null, b.products, b.products.run ? b.runIntake : null]);
  const row = r.rows[0];
  if (row.status !== "ok") return { status: row.status as "gone" | "name_taken" | "email_taken" };
  const email = (await q.query<{ email: string }>("select email from identity.signup_check($1)", [hashToken(token)])).rows[0].email;
  return { status: "ok", tenantId: row.tenant_id!, userId: row.user_id!, email, invitationId: row.invitation_id, inviteToken };
}
