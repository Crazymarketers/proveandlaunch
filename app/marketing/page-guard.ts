import "server-only";
import { can, notEntitled, type Actor } from "@/modules/identity/permissions";
import { forbidden } from "next/navigation";
import { requireActor } from "@/shared/security/request-context";

/**
 * Every marketing page starts here: a signed-in member of a business, then the marketing workspace permission
 * (owner, marketing lead or marketing member). Salespeople get null and the page shows the restricted state.
 * Pages still check their own permission on the server (for example marketing.approve or marketing.insight). A business
 * without Prove gets a 403.
 */
export async function marketingPage(): Promise<Actor | null> {
  const actor = await requireActor("business.read_own", { signIn: "/sign-in" });
  // A business without Prove gets a 403 whatever the role (no one there can open marketing).
  if (notEntitled(actor, "marketing.workspace")) forbidden();
  return can(actor, "marketing.workspace", { tenantId: actor.tenantId }) ? actor : null;
}

/** Unwraps a marketing read; a refused read is a server error the error boundary shows. */
export function data<T>(r: { ok: true; data: T } | { ok: false; error: string }): T {
  if (!r.ok) throw new Error(r.error);
  return r.data;
}

/**
 * Research pages: the marketing guard, then research.workspace. Anyone else gets a 403 from the server (the layout
 * already shows them the restricted state, so this only stops the page's own reads).
 */
export async function researchPage(): Promise<Actor> {
  const actor = await marketingPage();
  if (!actor || !can(actor, "research.workspace", { tenantId: actor.tenantId })) forbidden();
  return actor;
}
