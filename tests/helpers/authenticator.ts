/**
 * Test helper: gives a test user an authenticator app (two-step on, a known secret) and hands out a current code, for
 * actions that need "confirm it's you" (console credits, BetaSMS spec phase 2). Each call clears the spent step, so
 * tests can make several coded actions within one 30-second window, which a real person can't.
 */
import { encryptSecret } from "@/shared/security/crypto";
import { newTotpSecret, totpAt } from "@/platform/identity/totp";
import { asOwner } from "./fixtures";

const secrets = new Map<string, string>();

/** Turns two-step on for the user with a new secret. */
export async function giveAuthenticator(userId: string): Promise<void> {
  const s = newTotpSecret();
  secrets.set(userId, s);
  await asOwner("update identity.users set mfa_enabled = true, mfa_secret_enc = $2, mfa_last_step = 0 where id = $1", [userId, encryptSecret(s)]);
}

/** A code the user's app would show now (sets up the app first if needed). */
export async function codeFor(userId: string): Promise<string> {
  if (!secrets.has(userId)) await giveAuthenticator(userId);
  await asOwner("update identity.users set mfa_last_step = 0 where id = $1", [userId]);
  return totpAt(secrets.get(userId)!, Date.now());
}
