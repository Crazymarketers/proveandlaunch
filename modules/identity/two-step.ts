/**
 * Two-step sign-in from your own settings: whether it is on, and turning it off. Every role can do this for their own
 * account only (super admin in the console, owner in Settings, marketing in My account, sales in My profile).
 *
 * Turning it off is a sensitive change (ASVS V2.8 / V3.3), so it needs the current password and a current authenticator
 * or recovery code, both checked here on the server. Wrong guesses are throttled like sign-in, under a key of their own so
 * they never lock the person's sign-in. In one transaction it removes the authenticator secret and every recovery code,
 * signs out every other device and writes the audit entry. A notice goes to the account's email afterwards (best effort).
 *
 * Some people must use two-step: super admins and owners (build brief), and everyone in a business whose owner requires it.
 * They can still turn it off (for a lost or replaced phone), and the next sign-in asks them to set it up again with a fresh
 * QR code (see signIn in ./login.ts). The result says which applies so the screen can tell them.
 */

import "server-only";
import { z } from "zod";
import type { Queryable } from "@/shared/db/client";
import { appUrl } from "@/shared/config";
import { audit } from "@/shared/security/audit";
import { decryptSecret, hashToken } from "@/shared/security/crypto";
import { checkLock, recordAttempt } from "@/shared/security/rate-limit";
import { asActor } from "@/shared/security/guard";
import { sendMail } from "@/shared/mail/mailer";
import { MFA_REQUIRED } from "./sessions";
import { verifyPassword } from "./passwords";
import { verifyTotp } from "./totp";
import type { Actor } from "./permissions";

/** What the settings screens show. `why` says what makes two-step required, if anything. */
export type TwoStepStatus = { on: boolean; required: boolean; why: "role" | "business" | null; recoveryLeft: number };

/** The turn-off result: `required` means it comes back at the next sign-in. Errors name the field to fix. */
export type TurnOffResult = { ok: true; required: boolean } | { ok: false; error: string; field?: "password" | "code" };

type Meta = { ip: string; userAgent: string };
type Me = { email: string; password_hash: string; mfa_enabled: boolean; mfa_secret_enc: string | null; mfa_last_step: string; tenant_require_mfa: boolean };

/** Reads the caller's own row (and their business's two-step rule). `lock` takes a row lock for the change. */
async function me(q: Queryable, actor: Actor, lock = false): Promise<Me | undefined> {
  return (await q.query<Me>(
    `select u.email, u.password_hash, u.mfa_enabled, u.mfa_secret_enc, u.mfa_last_step::text, coalesce(t.require_mfa, false) tenant_require_mfa
       from identity.users u left join identity.tenants t on t.id = u.tenant_id
      where u.id = $1${lock ? " for update of u" : ""}`, [actor.userId])).rows[0];
}

function why(actor: Actor, u: Pick<Me, "tenant_require_mfa">): TwoStepStatus["why"] {
  if (MFA_REQUIRED.includes(actor.role)) return "role";
  return u.tenant_require_mfa ? "business" : null;
}

/** The signed-in person's own two-step status. */
export function myTwoStep(actor: Actor): Promise<TwoStepStatus> {
  return asActor(actor, async (q) => {
    const u = await me(q, actor);
    if (!u) throw new Error("Account not found");
    const left = (await q.query<{ n: number }>("select count(*)::int n from identity.recovery_codes where user_id = $1 and used_at is null", [actor.userId])).rows[0].n;
    const w = why(actor, u);
    return { on: u.mfa_enabled, required: w !== null, why: w, recoveryLeft: u.mfa_enabled ? left : 0 };
  });
}

const Input = z.object({ password: z.string().min(1).max(256), code: z.string().max(40) });

/** A 6-digit authenticator code, or a recovery code in the "abcd-efgh" form (any case, with or without the dash). */
function recoveryForm(code: string): string | null {
  const c = code.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : null;
}

/**
 * Turns off two-step sign-in for the caller's own account. Needs the current password and a current code. Keeps this
 * session (it already passed two-step) and signs out every other one. Audited as auth.mfa_turned_off.
 */
export async function turnOffMyTwoStep(actor: Actor, meta: Meta, input: { password: unknown; code: unknown }, sessionToken?: string): Promise<TurnOffResult> {
  const parsed = Input.safeParse({ password: String(input?.password ?? ""), code: String(input?.code ?? "") });
  if (!parsed.success) return parsed.error.issues[0].path[0] === "password"
    ? { ok: false, error: "Enter your current password.", field: "password" }
    : { ok: false, error: "Enter a code from your authenticator app, or a recovery code.", field: "code" };
  const { password } = parsed.data;
  const code = parsed.data.code.replace(/\s+/g, "");
  if (!code) return { ok: false, error: "Enter a code from your authenticator app, or a recovery code.", field: "code" };

  const guessKey = `two-step-off:${actor.userId}`;
  const lock = await checkLock(guessKey, meta.ip);
  if (lock.locked) return { ok: false, error: "Too many wrong tries. Wait 15 minutes, then try again." };

  const r = await asActor(actor, async (q): Promise<TurnOffResult & { email?: string; method?: string }> => {
    const u = await me(q, actor, true);
    if (!u) return { ok: false, error: "We couldn’t find your account. Sign in again." };
    if (!u.mfa_enabled) return { ok: false, error: "Two-step sign-in is already off." };
    if (!(await verifyPassword(u.password_hash, password))) return { ok: false, error: "That isn’t your current password.", field: "password" };

    let method: string | null = null;
    if (/^\d{6}$/.test(code) && u.mfa_secret_enc) {
      const step = verifyTotp(decryptSecret(u.mfa_secret_enc), code, Date.now(), Number(u.mfa_last_step));
      // Spend the step so the same code can't be used again (row is locked above).
      if (step !== null) { await q.query("update identity.users set mfa_last_step = $2 where id = $1", [actor.userId, step]); method = "authenticator code"; }
    } else {
      const rc = recoveryForm(code);
      const used = rc && (await q.query("update identity.recovery_codes set used_at = now() where id = (select id from identity.recovery_codes where user_id = $1 and code_hash = $2 and used_at is null limit 1)",
        [actor.userId, hashToken(rc)])).rowCount;
      if (used) method = "recovery code";
    }
    if (!method) return { ok: false, error: "That code didn’t match. Use the 6-digit code your app shows now, or a recovery code.", field: "code" };

    const w = why(actor, u);
    await q.query("update identity.users set mfa_enabled = false, mfa_secret_enc = null where id = $1", [actor.userId]);
    await q.query("delete from identity.recovery_codes where user_id = $1", [actor.userId]);
    const keep = sessionToken ? hashToken(sessionToken) : "";
    const ended = (await q.query("update identity.sessions set revoked_at = now() where user_id = $1 and revoked_at is null and token_hash <> $2", [actor.userId, keep])).rowCount ?? 0;
    await audit(q, {
      action: "auth.mfa_turned_off", targetType: "user", targetId: actor.userId, ip: meta.ip, userAgent: meta.userAgent,
      metadata: {
        field: "Two-step sign-in", before: "On", after: w ? "Off until next sign-in" : "Off", method, stillRequired: w !== null, otherDevicesSignedOut: ended,
        label: w ? "Turned off their own two-step sign-in; they set it up again at next sign-in" : "Turned off their own two-step sign-in; other devices signed out",
      },
    });
    return { ok: true, required: w !== null, email: u.email, method };
  });

  await recordAttempt(guessKey, meta.ip, r.ok);
  if (!r.ok) return r.field ? { ok: false, error: r.error, field: r.field } : { ok: false, error: r.error };
  // Security notice to the account itself, after the change is saved. Username-only logins have no real address.
  if (r.email && !r.email.endsWith("@no-email.invalid"))
    await sendMail({ to: r.email, template: "two_step_off", tenantId: actor.tenantId, data: { url: `${appUrl()}${actor.role === "super_admin" ? "/staff-sign-in" : "/sign-in"}`, stillRequired: r.required } })
      .catch((e) => console.error(JSON.stringify({ level: "error", msg: "two-step off notice not sent", error: (e as Error).message })));
  return { ok: true, required: r.required };
}

/** The answer to "confirm it's you" before a money action. */
export type CodeCheck = { ok: true } | { ok: false; error: string };

/**
 * Checks a current authenticator code from the signed-in person before a sensitive money action (BetaSMS spec: staff
 * need a one-time code before crediting a business). Only the 6-digit app code counts, not a recovery code, so a
 * printed sheet of codes can't move money. The step is spent so the same code can't be used twice, and wrong guesses
 * are throttled under a key of their own (they never lock the person's sign-in). Runs in its own transaction, before
 * the action, so the action's transaction holds no lock on the person's row.
 */
export async function confirmMyCode(actor: Actor, meta: Meta, code: unknown): Promise<CodeCheck> {
  const c = String(code ?? "").replace(/\s+/g, "");
  if (!/^\d{6}$/.test(c)) return { ok: false, error: "Enter the 6-digit code your authenticator app shows now." };
  const key = `money-code:${actor.userId}`;
  if ((await checkLock(key, meta.ip)).locked) return { ok: false, error: "Too many wrong codes. Wait 15 minutes, then try again." };
  const r = await asActor(actor, async (q): Promise<CodeCheck> => {
    const u = await me(q, actor, true);
    if (!u?.mfa_enabled || !u.mfa_secret_enc) return { ok: false, error: "Turn on two-step sign-in first. Money actions need a code from your authenticator app." };
    const step = verifyTotp(decryptSecret(u.mfa_secret_enc), c, Date.now(), Number(u.mfa_last_step));
    if (step === null) return { ok: false, error: "That code didn’t match. Use the code your app shows now." };
    await q.query("update identity.users set mfa_last_step = $2 where id = $1", [actor.userId, step]);
    return { ok: true };
  });
  await recordAttempt(key, meta.ip, r.ok);
  return r;
}
