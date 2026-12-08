import "server-only";
import { withAnonymous, actAs } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { hashToken } from "@/shared/security/crypto";
import { sendMail } from "@/shared/mail/mailer";
import { appUrl } from "@/shared/config";
import { hashPassword, validateNewPassword } from "./passwords";
import { ROLE_LABEL, type Role, type TenantRole } from "./permissions";

export const INVITE_DAYS = 7;

export function mailInvitation(m: { to: string; business: string; inviter: string; token: string }) {
  return sendMail({
    to: m.to, subject: `${m.inviter} invited you to ${m.business} on ProveAndLaunch`,
    text: `${m.inviter} invited you to join ${m.business} on ProveAndLaunch.\n\nJoin here: ${appUrl()}/invite/${m.token}\n\nThe link works for ${INVITE_DAYS} days. If you weren’t expecting this, ignore this email.`,
  });
}

export type InvitationView = { business: string; email: string; name: string; role: Role; state: "open" | "accepted" | "revoked" | "expired" | "closed" };

export async function lookupInvitation(token: string | undefined): Promise<InvitationView | null> {
  if (!token || token.length > 200) return null;
  const r = await withAnonymous((q) => q.query<InvitationView>("select business, email, name, role, state from identity.invitation_lookup($1)", [hashToken(token)]));
  return r.rows[0] ?? null;
}

export type AcceptResult =
  | { status: "ok"; userId: string; tenantId: string; role: Role }
  | { status: "invalid"; errors: { name?: string; password?: string } }
  | { status: "gone" | "email_taken" };

/** Creates the person's account from an invitation and records it, in one transaction. */
export async function acceptInvitation(token: string, input: { name: string; password: string }, meta: { ip: string; userAgent: string }): Promise<AcceptResult> {
  const name = String(input.name ?? "").trim().slice(0, 200);
  const password = String(input.password ?? "");
  const errors: { name?: string; password?: string } = {};
  if (!name) errors.name = "Enter your full name.";
  if (password.length < 12) errors.password = "Use 12 characters or more. A short sentence works well.";
  else {
    const p = await validateNewPassword(password);
    if (p.length) errors.password = p[0].endsWith(".") ? p[0] : p[0] + ".";
  }
  if (Object.keys(errors).length) return { status: "invalid", errors };
  if (!token || token.length > 200) return { status: "gone" };
  const hash = await hashPassword(password);
  return withAnonymous(async (q) => {
    const r = await q.query<{ status: string; user_id: string | null; tenant_id: string | null; role: Role | null }>(
      "select * from identity.invitation_accept($1, $2, $3)", [hashToken(token), name, hash]);
    const row = r.rows[0];
    if (row.status !== "ok") return { status: row.status as "gone" | "email_taken" };
    const role = row.role as TenantRole;
    await actAs(q, { tenantId: row.tenant_id!, userId: row.user_id!, role });
    await audit(q, { action: "team.joined", targetType: "user", targetId: row.user_id!, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { field: "Status", before: "Invited", after: "Active", label: `${name} joined as ${ROLE_LABEL[role]}` } });
    await publish(q, { type: "user.joined", tenantId: row.tenant_id, payload: { userId: row.user_id!, role } });
    return { status: "ok", userId: row.user_id!, tenantId: row.tenant_id!, role };
  });
}
