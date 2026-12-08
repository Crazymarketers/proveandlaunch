import "server-only";
import { withAnonymous, actAs } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { hashToken, newToken } from "@/shared/security/crypto";
import { sendMail } from "@/shared/mail/mailer";
import { appUrl } from "@/shared/config";
import { hashPassword, validateNewPassword } from "./passwords";
import type { TenantRole } from "./permissions";

/** Design copy: "a reset link is on its way. It works for 30 minutes." */
export const RESET = { minutes: 30, maxPerHour: 3 } as const;

/**
 * Sends a reset link if the email belongs to an active business account. Always resolves the same way,
 * so the sign-in page can't be used to find out which emails have accounts.
 */
export async function requestPasswordReset(email: string, why: "forgot" | "access_reset" = "forgot"): Promise<void> {
  const e = String(email ?? "").trim().toLowerCase().slice(0, 320);
  if (!e.includes("@")) return;
  const token = newToken();
  const r = await withAnonymous((q) => q.query<{ user_id: string; name: string; email: string }>(
    "select * from identity.reset_request($1, $2, $3, $4)", [e, hashToken(token), RESET.minutes, RESET.maxPerHour]));
  const u = r.rows[0];
  if (!u) return;
  await sendMail({
    to: u.email,
    subject: why === "forgot" ? "Reset your ProveAndLaunch password" : "Your ProveAndLaunch access was reset",
    text: `${why === "forgot" ? "Someone asked to reset the password for this account." : "Your business owner reset your access, so you were signed out everywhere."}\n\n`
      + `Choose a new password here: ${appUrl()}/reset/${token}\n\nThe link works for ${RESET.minutes} minutes and only once.`
      + (why === "forgot" ? " If it wasn’t you, ignore this email; your password stays the same." : ""),
  });
}

export async function resetLinkState(token: string | undefined): Promise<{ email: string } | null> {
  if (!token || token.length > 200) return null;
  const r = await withAnonymous((q) => q.query<{ email: string; live: boolean }>("select * from identity.reset_lookup($1)", [hashToken(token)]));
  return r.rows[0]?.live ? { email: r.rows[0].email } : null;
}

export type ResetResult = { status: "ok" } | { status: "invalid"; error: string } | { status: "gone" };

/** Sets the new password, ends every session, and spends the link, in one transaction with its audit entry. */
export async function completePasswordReset(token: string, password: string, meta: { ip: string; userAgent: string }): Promise<ResetResult> {
  const pw = String(password ?? "");
  if (pw.length < 12) return { status: "invalid", error: "Use 12 characters or more. A short sentence works well." };
  const problems = await validateNewPassword(pw);
  if (problems.length) return { status: "invalid", error: problems[0].endsWith(".") ? problems[0] : problems[0] + "." };
  if (!token || token.length > 200) return { status: "gone" };
  const hash = await hashPassword(pw);
  return withAnonymous(async (q) => {
    const r = await q.query<{ user_id: string; tenant_id: string; role: string }>("select * from identity.reset_complete($1, $2)", [hashToken(token), hash]);
    const u = r.rows[0];
    if (!u) return { status: "gone" as const };
    await actAs(q, { tenantId: u.tenant_id, userId: u.user_id, role: u.role as TenantRole });
    await audit(q, { action: "auth.password_reset", targetType: "user", targetId: u.user_id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { field: "Password", before: "—", after: "Changed", label: "Password reset by email link" } });
    return { status: "ok" as const };
  });
}
