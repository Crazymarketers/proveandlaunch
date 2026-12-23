/**
 * Server action for the password reset form. The reset link is the proof (no session yet); the identity module checks
 * it, ends every other session and spends the link.
 */
"use server";
import { completePasswordReset } from "@/platform/identity/password-reset";
import { requestMeta } from "@/shared/security/request-context";

/**
 * Sets a new password from a reset link. The token is checked and used up on the server; other sessions are signed
 * out by the identity module.
 */
export async function setNewPassword(token: string, password: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const r = await completePasswordReset(String(token ?? ""), String(password ?? "").slice(0, 1024), await requestMeta());
  if (r.status === "ok") return { ok: true };
  return { ok: false, error: r.status === "invalid" ? r.error : "This link has expired or was already used. Ask for a new one from the sign-in page." };
}
