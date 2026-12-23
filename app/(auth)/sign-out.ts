/**
 * Sign-out, shared by the business and staff sign-out routes: revokes the session on the server, audits it in the
 * person's own business (or the platform for staff) and clears the cookie. One place, so both routes end a session
 * the same way.
 */
import "server-only";
import { NextResponse, type NextRequest } from "next/server";
import { cookies } from "next/headers";
import { getSession, revokeSession, SESSION } from "@/platform/identity/sessions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { requestMeta } from "@/shared/security/request-context";

/** Shared by the staff and business sign-out routes. */
export async function signOut(req: NextRequest, to: string) {
  const jar = await cookies();
  const token = jar.get(SESSION.cookie)?.value;
  if (token) {
    const s = await getSession(token);
    if (s) {
      const meta = await requestMeta();
      const entry = { action: "auth.signed_out", ip: meta.ip, userAgent: meta.userAgent };
      if (s.role === "super_admin") await withPlatform({ userId: s.userId }, (q) => audit(q, entry));
      else if (s.tenantId) await withTenant({ tenantId: s.tenantId, userId: s.userId, role: s.role }, (q) => audit(q, entry));
    }
    await revokeSession(token);
  }
  jar.delete(SESSION.cookie);
  return NextResponse.redirect(new URL(to, req.url), 303);
}
