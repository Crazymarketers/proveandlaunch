import "server-only";
import { can, type Actor } from "@/modules/identity/permissions";
import { forbidden } from "next/navigation";
import { requireActor } from "@/shared/security/request-context";

/** Every sales page starts here: a signed-in member of a business, then the sales workspace permission. */
export async function salesPage(): Promise<Actor | null> {
  const actor = await requireActor("business.read_own", { signIn: "/sign-in" });
  return can(actor, "sales.workspace", { tenantId: actor.tenantId }) ? actor : null;
}

/**
 * For pages: the actor, or the forbidden boundary. Next renders the layout and the page together, so a page
 * can't rely on the layout's "Restricted" panel having stopped it.
 */
export async function salesActor(): Promise<Actor> {
  return (await salesPage()) ?? forbidden();
}

/** Owner, sales co-admin and sales manager see the whole team's work; reps see their own. */
export const seesTeam = (actor: Actor): boolean => can(actor, "sales.team", { tenantId: actor.tenantId });

/** Unwraps a sales read; a refused read is a server error the error boundary shows. */
export function data<T>(r: { ok: true; data: T } | { ok: false; error: string }): T {
  if (!r.ok) throw new Error(r.error);
  return r.data;
}
