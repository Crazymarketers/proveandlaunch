/**
 * Server action for accepting an invitation. No session yet, so the token itself is the proof: the identity module
 * checks it, uses it up and writes the audit entry in one transaction.
 */
"use server";
import { acceptInvitation } from "@/platform/identity/invitations";
import { requestMeta } from "@/shared/security/request-context";

/** The answer to accepting an invitation: done, or which field is wrong, or the invitation is gone or already used. */
export type JoinResult = { ok: true } | { ok: false; en?: string; ep?: string; gone?: boolean; taken?: boolean };

/**
 * Accepts an invitation: sets the person's name and password and joins the business. The token is checked and used
 * up on the server.
 */
export async function join(token: string, name: string, password: string): Promise<JoinResult> {
  const r = await acceptInvitation(String(token ?? ""), { name: String(name ?? ""), password: String(password ?? "").slice(0, 1024) }, await requestMeta());
  if (r.status === "ok") return { ok: true };
  if (r.status === "invalid") return { ok: false, en: r.errors.name, ep: r.errors.password };
  return { ok: false, gone: r.status === "gone", taken: r.status === "email_taken" };
}
