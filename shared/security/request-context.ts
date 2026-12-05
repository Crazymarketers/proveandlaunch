/**
 * Request helpers for pages and server actions: the caller's IP and user agent, the session cookie, and
 * `requireActor()`, which signs in, checks a permission on the server and redirects when either fails.
 */

import "server-only";
import { cookies, headers } from "next/headers";
import { forbidden, redirect } from "next/navigation";
import { SESSION } from "@/modules/identity/sessions";
import { ForbiddenError, UnauthenticatedError } from "@/modules/identity/errors";
import type { Actor, Permission } from "@/modules/identity/permissions";
import { authorize, type RequestMeta } from "./guard";
import { clientIp } from "./client-ip";

/** The caller's IP (from the trusted proxy header) and a capped user agent, for audit rows and throttling. */
export async function requestMeta(): Promise<RequestMeta> {
  const h = await headers();
  return { ip: clientIp(h), userAgent: (h.get("user-agent") ?? "").slice(0, 400) };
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
