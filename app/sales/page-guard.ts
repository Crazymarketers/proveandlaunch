/**
 * The sales workspace page guard and a helper that unwraps module reads for pages.
 */

import "server-only";
import { forbidden } from "next/navigation";
import { can, notEntitled, type Actor } from "@/platform/identity/permissions";
import { requireActor } from "@/shared/security/request-context";

/**
 * Every sales page starts here: a signed-in member of a business, then the sales workspace permission (owner, sales
 * co-admin, sales manager or rep). A business without Launch gets a 403; a role that doesn't sell gets null (the restricted state).
 */
export async function salesPage(): Promise<Actor | null> {
  const actor = await requireActor("business.read_own", { signIn: "/sales-sign-in" });
  if (notEntitled(actor, "sales.workspace")) forbidden();
  return can(actor, "sales.workspace", { tenantId: actor.tenantId }) ? actor : null;
}

/**
 * What each sales page calls: the same guard, answered with a 403 for a role that doesn't sell. The layout already
 * shows that person the restricted state, but Next runs the page beside it, and a page that carried on without an
 * actor crashed and filed a false code bug for the automatic fixer.
 */
export async function salesOnly(): Promise<Actor> {
  const actor = await salesPage();
  if (!actor) forbidden();
  return actor;
}

/** Whether the person sees every seller's work (owner, sales co-admin, sales manager). Reps see their own. */
export const seesTeam = (actor: Actor): boolean => can(actor, "sales.team", { tenantId: actor.tenantId });

/** Unwraps a sales read; a refused read is a server error the error boundary shows. */
export function data<T>(r: { ok: true; data: T } | { ok: false; error: string }): T {
  if (!r.ok) throw new Error(r.error);
  return r.data;
}
