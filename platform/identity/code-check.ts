/**
 * "Confirm it's you" before a money action: checks a current authenticator code from the signed-in person. Split out
 * of two-step.ts because two-step also emails people (turning two-step off), and email goes out through integrations,
 * which uses identity's main door. With this check in its own file, identity's main door (index.ts) sends no email and
 * integrations can import it without an import loop (review 2026-12-20, finding F-100, step 4).
 */
import "server-only";
import { decryptSecret } from "@/shared/security/crypto";
import { checkLock, recordAttempt } from "@/shared/security/rate-limit";
import { asActor } from "@/shared/security/guard";
import { verifyTotp } from "./totp";
import type { Actor } from "./permissions";

type Meta = { ip: string; userAgent: string };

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
    const u = (await q.query<{ mfa_enabled: boolean; mfa_secret_enc: string | null; mfa_last_step: string }>(
      "select mfa_enabled, mfa_secret_enc, mfa_last_step::text from identity.users where id = $1 for update", [actor.userId])).rows[0];
    if (!u?.mfa_enabled || !u.mfa_secret_enc) return { ok: false, error: "Turn on two-step sign-in first. Money actions need a code from your authenticator app." };
    const step = verifyTotp(decryptSecret(u.mfa_secret_enc), c, Date.now(), Number(u.mfa_last_step));
    if (step === null) return { ok: false, error: "That code didn’t match. Use the code your app shows now." };
    await q.query("update identity.users set mfa_last_step = $2 where id = $1", [actor.userId, step]);
    return { ok: true };
  });
  await recordAttempt(key, meta.ip, r.ok);
  return r;
}
