/**
 * Request helpers for pages and server actions: the caller's IP and user agent, the session cookie, and
 * `requireActor()`, which signs in, checks a permission on the server and redirects when either fails.
 */

import "server-only";
import { cookies, headers } from "next/headers";
import { forbidden, redirect } from "next/navigation";
import { SESSION } from "@/platform/identity/sessions";
import { ForbiddenError, UnauthenticatedError } from "@/platform/identity/errors";
import type { Actor, Permission } from "@/platform/identity/permissions";
import type { Product } from "@/platform/identity/entitlements";
import { authorize, type RequestMeta } from "./guard";
import { clientIp } from "./client-ip";

/** The caller's IP (from the trusted proxy header), a capped user agent, and the path and host for the product checks. */
export async function requestMeta(): Promise<RequestMeta> {
  const h = await headers();
  // x-path is set by proxy.ts on every request (it overwrites anything the browser sent); host is the address asked for.
  const path = h.get("x-path") ?? undefined, host = h.get("host") ?? undefined;
  return { ip: clientIp(h), userAgent: (h.get("user-agent") ?? "").slice(0, 400), ...(path ? { path: path.slice(0, 500) } : {}), ...(host ? { host: host.slice(0, 260) } : {}) };
}

/** The raw session token from the cookie, if any. */
export async function sessionToken(): Promise<string | undefined> {
  return (await cookies()).get(SESSION.cookie)?.value;
}

/**
 * Call at the top of every page and server action. Returns the actor, or redirects to sign-in,
 * or renders the permission-denied state. The UI never decides access; this does.
 */
export async function requireActor(
  perm: Permission,
  opts: { signIn?: string; target?: { tenantId?: string | null } } = {},
): Promise<Actor> {
  try {
    return await authorize(await sessionToken(), perm, await requestMeta(), opts.target);
  } catch (e) {
    if (e instanceof UnauthenticatedError) redirect(opts.signIn ?? (perm.startsWith("platform.") ? "/staff-sign-in" : "/sign-in"));
    if (e instanceof ForbiddenError) forbidden();
    throw e;
  }
}

/**
 * For pages and actions whose permission isn't tied to a product (an owner's sales setup uses business.settings): answers
 * 403 when the business doesn't have the product. The request guard checks the section's path too; this keeps the check
 * when the path isn't known.
 */
export function requireProduct(actor: Actor, product: Product): void {
  if (actor.products && actor.products[product] !== true) forbidden();
}

/** Sets the session cookie: httpOnly, secure, SameSite=Lax, expiring with the session. */
export async function setSessionCookie(token: string, expiresAt: Date) {
  (await cookies()).set(SESSION.cookie, token, {
    httpOnly: true, secure: true, sameSite: "lax", path: "/", expires: expiresAt,
  });
}

/** Removes the session cookie (sign-out). */
export async function clearSessionCookie() {
  (await cookies()).delete(SESSION.cookie);
}
