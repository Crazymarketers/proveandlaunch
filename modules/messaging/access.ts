import "server-only";
import { assertCan, type Actor, type Permission } from "@/modules/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";

/**
 * The two ways into the messaging tables, shared by the actions (index.ts) and the console's read views (console.ts),
 * so every read and write checks its permission on the server the same way before it touches the database.
 */

/** Runs fn as the super admin after checking platform.sms.manage. */
export async function asPlatform<T>(actor: Actor, fn: (q: Queryable) => Promise<T>): Promise<T> {
  assertCan(actor, "platform.sms.manage");
  return withPlatform({ userId: actor.userId }, fn);
}

/** Runs fn in the actor's business after checking the permission (which also needs the SMS add-on on). */
export async function asBusiness<T>(actor: Actor, perm: Permission, fn: (q: Queryable, tenantId: string) => Promise<T>): Promise<T> {
  assertCan(actor, perm, { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!;
  return withTenant({ tenantId, userId: actor.userId, role: actor.role as "owner" }, (q) => fn(q, tenantId));
}
