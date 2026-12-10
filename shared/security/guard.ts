/**
 * Server-side authorization: resolves the session to an actor, checks a permission and runs the work in the right
 * database context (platform or tenant). Pages and server actions reach this through ./request-context.ts.
 */

import "server-only";
import { cache } from "react";
import { getSession } from "@/modules/identity/sessions";
import { can, type Actor, type Permission } from "@/modules/identity/permissions";
import { ForbiddenError, UnauthenticatedError } from "@/modules/identity/errors";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "./audit";

/** The caller's IP and user agent, kept for the audit log and login throttling. */
export type RequestMeta = { ip: string; userAgent: string };

/**
 * A page's layout and the page itself both check the session. Within one server render React's cache() answers the
 * second check from the first (same token, same request), so a page view looks the session up once. Outside a render
 * (server actions, route handlers, tests) cache() just calls through, so every action still checks afresh.
 */
const sessionFor = cache((token: string | undefined) => getSession(token));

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
  const s = await sessionFor(token);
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
