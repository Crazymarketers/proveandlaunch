/**
 * Team invitations: emailing the link, looking up a link before sign-up, and accepting it. Links carry a random
 * token; the database keeps only its SHA-256 hash.
 */

import "server-only";
import { withAnonymous, actAs } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { hashToken } from "@/shared/security/crypto";
import { sendMail } from "@/shared/mail/mailer";
import { appUrl } from "@/shared/config";
import { hashPassword, validateNewPassword } from "./passwords";
import { roleLabel, type Role } from "./permissions";

/** How long an invitation link stays open. */
export const INVITE_DAYS = 7;

/** Emails an invitation link. The token is only ever in the email, never stored. */
export function mailInvitation(m: { to: string; business: string; inviter: string; token: string }) {
  return sendMail({ to: m.to, template: "invite", data: { inviter: m.inviter, business: m.business, url: `${appUrl()}/invite/${m.token}`, days: INVITE_DAYS } });
}

/** What the invitation page may show about a link: the business, email, name, role and whether it's still open. */
export type InvitationView = { business: string; email: string; name: string; role: Role; state: "open" | "accepted" | "revoked" | "expired" | "closed" };

/** Looks up an invitation by its token, without signing anyone in. Null for unknown tokens. */
export async function lookupInvitation(token: string | undefined): Promise<InvitationView | null> {
  if (!token || token.length > 200) return null;
  const r = await withAnonymous((q) => q.query<InvitationView>("select business, email, name, role, state from identity.invitation_lookup($1)", [hashToken(token)]));
  return r.rows[0] ?? null;
}

/** Joined, field errors, or the link is gone / the email already has an account. */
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
    const role = row.role as Exclude<Role, "super_admin">;
    await actAs(q, { tenantId: row.tenant_id!, userId: row.user_id!, role });
    await audit(q, { action: "team.joined", targetType: "user", targetId: row.user_id!, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { field: "Status", before: "Invited", after: "Active", label: `${name} joined as ${roleLabel(role)}` } });
    await publish(q, { type: "user.joined", tenantId: row.tenant_id, payload: { userId: row.user_id!, role } });
    return { status: "ok", userId: row.user_id!, tenantId: row.tenant_id!, role };
  });
}
