/**
 * Server-side authorization: resolves the session to an actor, checks a permission and runs the work in the right
 * database context (platform or tenant). Pages and server actions reach this through ./request-context.ts.
 */

import "server-only";
import { cache } from "react";
import { actingRole, getSession } from "@/platform/identity/sessions";
import { can, type Actor, type Permission, partPathAllowed } from "@/platform/identity/permissions";
import { NO_PRODUCTS, pathAllowed } from "@/platform/identity/entitlements";
import { servicePathAllowed } from "@/platform/identity/services";
import { brandForHost } from "@/platform/business/white-label";
import { ForbiddenError, UnauthenticatedError } from "@/platform/identity/errors";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "./audit";

/**
 * The caller's IP and user agent, kept for the audit log and login throttling. Pages, actions and API routes also pass
 * the request's path (set by proxy.ts, never by the browser) and host, for the product and company-domain checks.
 */
export type RequestMeta = { ip: string; userAgent: string; path?: string; host?: string };

/**
 * A page's layout and the page itself both check the session. Within one server render React's cache() answers the
 * second check from the first (same token, same request), so a page view looks the session up once. Outside a render
 * (server actions, route handlers, tests) cache() just calls through, so every action still checks afresh.
 */
const sessionFor = cache((token: string | undefined) => getSession(token));
/** Which business owns a company's own address (null on the platform's address). Once per render, like the session. */
const hostFor = cache((host: string | undefined) => brandForHost(host));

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
  // On a company's own address (app.brightsmile.com) only that company's people are signed in. Anyone else, platform
  // staff included, is treated as signed out there, so a branded app never shows another business or the console.
  if (meta.host) {
    const owner = await hostFor(meta.host);
    if (owner && owner.tenantId !== s.tenantId) throw new UnauthenticatedError();
  }
  // Products travel with the actor, so can() and every module's assertCan() refuse what the business hasn't switched on.
  // So do the services the owner gave this person (null: no limit) and the parts switched off above them.
  // Someone with several jobs acts in the one this section belongs to (platform/identity/jobs.ts); always one they hold.
  const actor: Actor = s.tenantId ? { userId: s.userId, tenantId: s.tenantId, role: actingRole(s.jobs, perm, meta.path), jobs: s.jobs, products: s.products ?? NO_PRODUCTS, services: s.services ?? null, partsOff: s.partsOff ?? [], partsSoon: s.partsSoon ?? [] }
    // Staff carry their staff role (migration 0098), so can() keeps a limited staff member to their role's permissions.
    : { userId: s.userId, tenantId: s.tenantId, role: s.role, staffPerms: s.staffPerms, staffLevel: s.staffLevel };
  // With no explicit target, a tenant permission applies to the actor's own business (RLS pins that too).
  const allowed = can(actor, perm, target ?? { tenantId: actor.tenantId });
  // The section being opened must belong to a product the business has (a Run-only business gets 403 on /sales, for example).
  // ...and to a service the owner gave this person (a rep without Sales gets 403 on /sales).
  // ...and to a part that nobody above them switched off (super admin, reseller or owner).
  const sectionOk = !actor.products || !meta.path || (pathAllowed(actor.products, meta.path) && servicePathAllowed(actor.services, meta.path) && partPathAllowed(actor.partsOff, meta.path));
  if (allowed && sectionOk) return actor;
  // When only a switched-off part made can() say no, it is the same case as a switched-off page.
  const partOnly = !allowed && !!actor.partsOff?.length && can({ ...actor, partsOff: [] }, perm, target ?? { tenantId: actor.tenantId });
  const reason = partOnly ? "part_off" : !allowed ? null : !pathAllowed(actor.products!, meta.path ?? "") ? "product_off" : servicePathAllowed(actor.services, meta.path ?? "") ? "part_off" : "service_off";

  await asActor(actor, async (q) => {
    await audit(q, {
      action: "security.permission_denied", targetType: "permission", targetId: perm,
      ip: meta.ip, userAgent: meta.userAgent,
      metadata: { targetTenantId: target?.tenantId ?? null, ...(reason ? { path: meta.path?.slice(0, 200), reason } : {}) },
    });
    // Switching a part off for everyone sends many people with an open page here at once. That is our own change, not an
    // attack, so it stays in the audit log and doesn't raise a security alert.
    if (reason === "part_off") return;
    await q.query("select admin.record_security_signal('failed_permission_check', 'medium', $1, $2::jsonb)", [
      `${actor.role} tried ${perm}`, JSON.stringify({ permission: perm, ip: meta.ip }),
    ]);
  });
  throw new ForbiddenError(perm);
}
