/**
 * The workspace guard (signed in, owner, marketing or research), then the page's own permission. Anyone without
 * it gets null and the page shows the permission-denied state.
 */
import "server-only";
import { can, type Actor, type Permission } from "@/platform/identity/permissions";
import { workspacePage } from "../../page-guard";

/**
 * Experiment pages call this first: the workspace guard, then the page's own permission (results view by default).
 * Null means the permission-denied state.
 */
export async function experimentPage(perm: Permission = "research.results.view"): Promise<Actor | null> {
  const actor = await workspacePage();
  return actor && can(actor, perm, { tenantId: actor.tenantId }) ? actor : null;
}
