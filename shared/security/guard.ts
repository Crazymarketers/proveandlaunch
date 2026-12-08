import "server-only";
import { getSession } from "@/modules/identity/sessions";
import { can, isPlatformRole, type Actor, type Permission } from "@/modules/identity/permissions";
import { ForbiddenError, UnauthenticatedError } from "@/modules/identity/errors";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "./audit";

export type RequestMeta = { ip: string; userAgent: string };

/**
 * Runs fn as the actor: platform context for the super admin, tenant context for business roles.
 * Specialists get no data access until client assignments exist (task 17), so they are refused here.
 */
export function asActor<T>(actor: Actor, fn: (q: Queryable) => Promise<T>): Promise<T> {
  if (actor.role === "super_admin") return withPlatform({ userId: actor.userId }, fn);
  if (isPlatformRole(actor.role) || !actor.tenantId) throw new ForbiddenError("platform.console");
  return withTenant({ tenantId: actor.tenantId, userId: actor.userId, role: actor.role }, fn);
}

/** Where a person's own security events are written: the platform log for staff, their business's log otherwise. */
function asAuditor<T>(actor: Actor, fn: (q: Queryable) => Promise<T>): Promise<T> {
  if (isPlatformRole(actor.role)) return withPlatform({ userId: actor.userId }, fn);
  return asActor(actor, fn);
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

  await asAuditor(actor, async (q) => {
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
