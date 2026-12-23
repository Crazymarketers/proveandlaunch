/**
 * Every marketing page starts here: a signed-in member of a business, then the marketing workspace permission
 * (owner, marketing lead or marketing member). Salespeople get null and the page shows the restricted state.
 * Pages still check their own permission on the server (for example marketing.approve or marketing.insight). A business
 * without Prove gets a 403.
 */
import "server-only";
import { can, notEntitled, type Actor } from "@/platform/identity/permissions";
import { forbidden, redirect } from "next/navigation";
import { requireActor } from "@/shared/security/request-context";

/**
 * Marketing pages call this first. Null means the person may not use the marketing workspace and the page shows
 * the restricted state.
 */
export async function marketingPage(): Promise<Actor | null> {
  const actor = await requireActor("business.read_own", { signIn: "/sign-in" });
  // A business without Prove gets a 403 whatever the role (no one there can open marketing).
  if (notEntitled(actor, "marketing.workspace")) forbidden();
  return can(actor, "marketing.workspace", { tenantId: actor.tenantId }) ? actor : null;
}

/** Marketing-only pages: the marketing workspace, or a 403 from the server (research roles get past the frame). */
export async function marketingOnly(): Promise<Actor> {
  const actor = await marketingPage();
  if (!actor) forbidden();
  return actor;
}

/**
 * The marketing app's frame: the marketing department, the research department or the owner. Research lives in this
 * app, so research roles get in here, but marketing pages still use marketingPage and refuse them.
 */
export async function workspacePage(): Promise<Actor | null> {
  const actor = await requireActor("business.read_own", { signIn: "/sign-in" });
  // A business without Prove gets a 403 whatever the role: research and marketing both belong to Prove.
  if (notEntitled(actor, "marketing.workspace") || notEntitled(actor, "research.workspace")) forbidden();
  const t = { tenantId: actor.tenantId };
  return can(actor, "marketing.workspace", t) || can(actor, "research.workspace", t) ? actor : null;
}

/** The marketing home page: research-only roles go to research; anyone else without marketing gets a 403. */
export async function marketingHome(): Promise<Actor> {
  const actor = await marketingPage();
  if (actor) return actor;
  const me = await workspacePage();
  if (me) redirect("/marketing/research");
  forbidden();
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
  const actor = await workspacePage();
  if (!actor || !can(actor, "research.workspace", { tenantId: actor.tenantId })) forbidden();
  return actor;
}
