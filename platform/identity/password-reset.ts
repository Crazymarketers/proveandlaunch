/**
 * Password reset by email link: request (never reveals whether an account exists), check the link, set the new
 * password.
 */

import "server-only";
import { withAnonymous, actAs } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { hashToken, newToken } from "@/shared/security/crypto";
import { sendMail } from "@/shared/mail/mailer";
import { appUrl } from "@/shared/config";
import { hashPassword, validateNewPassword } from "./passwords";
import type { Role } from "./permissions";
import { userEmail } from "./directory";

/** Design copy: "a reset link is on its way. It works for 30 minutes." */
export const RESET = { minutes: 30, maxPerHour: 3 } as const;

/**
 * Sends a reset link if the email belongs to an active business account. Always resolves the same way,
 * so the sign-in page can't be used to find out which emails have accounts.
 */
export async function requestPasswordReset(email: string, why: "forgot" | "access_reset" = "forgot", opts: { defer?: (work: () => Promise<void>) => void } = {}): Promise<void> {
  const e = String(email ?? "").trim().toLowerCase().slice(0, 320);
  if (!e.includes("@")) return;
  const token = newToken();
  const r = await withAnonymous((q) => q.query<{ user_id: string; name: string; email: string }>(
    "select * from identity.reset_request($1, $2, $3, $4)", [e, hashToken(token), RESET.minutes, RESET.maxPerHour]));
  const u = r.rows[0];
  if (!u) return;
  // A failed send must look the same as an unknown email, or the error itself tells people which emails have accounts.
  const send = () => sendMail({ to: u.email, template: "password_reset", data: { url: `${appUrl()}/reset/${token}`, minutes: RESET.minutes, why } });
  // The owner resetting someone's access should hear about a failure; only the public form must stay silent.
  if (why !== "forgot") return send();
  const quiet = () => send().catch((e) => console.error(JSON.stringify({ level: "error", msg: "reset email not sent", error: (e as Error).message })));
  // On the public form the email goes out after the answer (opts.defer is Next's after()), so a known email doesn't
  // answer measurably slower than an unknown one (QA review M4: account discovery by timing).
  if (opts.defer) opts.defer(quiet); else await quiet();
}

/** Whether a reset link is still usable, and for which email. Null for unknown or spent links. */
export async function resetLinkState(token: string | undefined): Promise<{ email: string } | null> {
  if (!token || token.length > 200) return null;
  const r = await withAnonymous((q) => q.query<{ email: string; live: boolean }>("select * from identity.reset_lookup($1)", [hashToken(token)]));
  return r.rows[0]?.live ? { email: r.rows[0].email } : null;
}

/** Done, a problem with the new password, or the link is gone. */
export type ResetResult = { status: "ok" } | { status: "invalid"; error: string } | { status: "gone" };

/** Sets the new password, ends every session, and spends the link, in one transaction with its audit entry. */
export async function completePasswordReset(token: string, password: string, meta: { ip: string; userAgent: string }): Promise<ResetResult> {
  const pw = String(password ?? "");
  if (pw.length < 12) return { status: "invalid", error: "Use 12 characters or more. A short sentence works well." };
  const problems = await validateNewPassword(pw);
  if (problems.length) return { status: "invalid", error: problems[0].endsWith(".") ? problems[0] : problems[0] + "." };
  if (!token || token.length > 200) return { status: "gone" };
  const hash = await hashPassword(pw);
  const done = await withAnonymous(async (q) => {
    const r = await q.query<{ user_id: string; tenant_id: string; role: Role }>("select * from identity.reset_complete($1, $2)", [hashToken(token), hash]);
    const u = r.rows[0];
    if (!u) return { status: "gone" as const, email: null };
    await actAs(q, { tenantId: u.tenant_id, userId: u.user_id, role: u.role as Exclude<Role, "super_admin"> });
    await audit(q, { action: "auth.password_reset", targetType: "user", targetId: u.user_id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { field: "Password", before: "—", after: "Changed", label: "Password reset by email link" } });
    return { status: "ok" as const, email: await userEmail(q, u.user_id), tenantId: u.tenant_id };
  });
  // A security notice to the account itself, after the change is saved. Best effort: the new password already works.
  if (done.status === "ok" && done.email)
    await sendMail({ to: done.email, template: "password_changed", tenantId: done.tenantId, data: { url: `${appUrl()}/sign-in` } })
      .catch((e) => console.error(JSON.stringify({ level: "error", msg: "password changed notice not sent", error: (e as Error).message })));
  return { status: done.status };
}
