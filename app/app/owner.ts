/**
 * Every owner page starts here: a signed-in member of a business (else sign-in), then the page's own
 * permission. A salesperson gets null and the page shows the "Only the owner" state. With `product`, a business
 * without that product gets a 403 (the section isn't part of what it bought), whatever the role.
 */
import "server-only";
import { can, notEntitled, type Actor, type Permission } from "@/platform/identity/permissions";
import { forbidden } from "next/navigation";
import { requireActor, requireProduct } from "@/shared/security/request-context";
import type { Product } from "@/platform/identity/entitlements";
import { withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";

/**
 * Owner pages call this first: signed in (else sign-in), the product switched on when given, then the page's own
 * permission. Null means the page shows its permission-denied state.
 */
export async function ownerPage(perm: Permission, product?: Product): Promise<Actor | null> {
  const actor = await requireActor("business.read_own", { signIn: "/sign-in" });
  if (product) requireProduct(actor, product);
  if (notEntitled(actor, perm)) forbidden();
  return can(actor, perm, { tenantId: actor.tenantId }) ? actor : null;
}

/** The Run pages (Today, Results, Agents, Approvals, Specialist): the owner of a business with Run, else 403. */
export async function runPage(): Promise<Actor> {
  return requireActor("run.workspace", { signIn: "/sign-in" });
}

/** Runs fn in the actor's own business transaction (RLS), for owner pages that already passed ownerPage(). */
export function asOwner<T>(actor: Actor, fn: (q: Queryable, tenantId: string) => Promise<T>): Promise<T> {
  return withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" }, (q) => fn(q, actor.tenantId!));
}
