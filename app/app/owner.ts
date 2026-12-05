import "server-only";
import { can, type Actor, type Permission } from "@/modules/identity/permissions";
import { requireActor } from "@/shared/security/request-context";
import { withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";

/**
 * Every owner page starts here: a signed-in member of a business (else sign-in), then the page's own
 * permission. A salesperson gets null and the page shows the "Only the owner" state.
 */
export async function ownerPage(perm: Permission): Promise<Actor | null> {
  const actor = await requireActor("business.read_own", { signIn: "/sign-in" });
  return can(actor, perm, { tenantId: actor.tenantId }) ? actor : null;
}

/** Runs fn in the actor's own business transaction (RLS), for owner pages that already passed ownerPage(). */
export function asOwner<T>(actor: Actor, fn: (q: Queryable, tenantId: string) => Promise<T>): Promise<T> {
  return withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" }, (q) => fn(q, actor.tenantId!));
}
