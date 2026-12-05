/**
 * Server-side authorization: resolves the session to an actor, checks a permission and runs the work in the right
 * database context (platform or tenant). Pages and server actions reach this through ./request-context.ts.
 */

import "server-only";
import { getSession } from "@/modules/identity/sessions";
import { can, type Actor, type Permission } from "@/modules/identity/permissions";
import { ForbiddenError, UnauthenticatedError } from "@/modules/identity/errors";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "./audit";

/** The caller's IP and user agent, kept for the audit log and login throttling. */
export type RequestMeta = { ip: string; userAgent: string };

/** Runs fn as the actor: platform context for staff, tenant context for everyone else. */
export function asActor<T>(actor: Actor, fn: (q: Queryable) => Promise<T>): Promise<T> {
  if (actor.role === "super_admin") return withPlatform({ userId: actor.userId }, fn);
  return withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role }, fn);
}

/**
 * The server-side check behind every page and server action. Loads the session from the token,
 * then checks the permission. A refusal is audited and raised as a security signal.
 */
export async function authorize(
  token: string | undefined,
  perm: Permission,
  meta: RequestMeta,
  target?: { tenantId?: string | null },
): Promise<Actor> {
  const s = await getSession(token);
  if (!s) throw new UnauthenticatedError();
  const actor: Actor = { userId: s.userId, tenantId: s.tenantId, role: s.role };
  // With no explicit target, a tenant permission applies to the actor's own business (RLS pins that too).
  if (can(actor, perm, target ?? { tenantId: actor.tenantId })) return actor;

  await asActor(actor, async (q) => {
    await audit(q, {
      action: "security.permission_denied", targetType: "permission", targetId: perm,
      ip: meta.ip, userAgent: meta.userAgent, metadata: { targetTenantId: target?.tenantId ?? null },
    });
    await q.query("select admin.record_security_signal('failed_permission_check', 'medium', $1, $2::jsonb)", [
      `${s.role} tried ${perm}`, JSON.stringify({ permission: perm, ip: meta.ip }),
    ]);
  });
  throw new ForbiddenError(perm);
}
