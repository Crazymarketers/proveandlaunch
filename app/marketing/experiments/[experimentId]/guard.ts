import "server-only";
import { can, type Actor, type Permission } from "@/modules/identity/permissions";
import { marketingPage } from "../../page-guard";

/**
 * The marketing workspace guard (signed in, owner or marketing team), then the page's own permission. Anyone without
 * it gets null and the page shows the permission-denied state.
 */
export async function experimentPage(perm: Permission = "research.results.view"): Promise<Actor | null> {
  const actor = await marketingPage();
  return actor && can(actor, perm, { tenantId: actor.tenantId }) ? actor : null;
}
