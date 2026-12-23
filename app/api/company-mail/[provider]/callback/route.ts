/**
 * Route `/api/company-mail/[provider]/callback`: where Google or Microsoft returns the owner after connecting the
 * company's mail. Kept apart from the start route so each half checks its own proof (session, then the signed state).
 */
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { authorize, asActor } from "@/shared/security/guard";
import { requestMeta, sessionToken } from "@/shared/security/request-context";
import { ForbiddenError, UnauthenticatedError } from "@/platform/identity/errors";
import { companyMailbox } from "@/platform/integrations";

const BACK = "/app/sales/setup/email";
const clear = { httpOnly: true, secure: true, sameSite: "lax" as const, path: "/", maxAge: 0 };

/**
 * Google or Microsoft sends the owner back here: after their sign-in, and (Microsoft) again after the organisation's
 * admin approved the app. The code is swapped server-side and the organisation is proven from the provider's own token
 * answer. Microsoft's first return goes straight on to the admin-consent page for that organisation. The browser only
 * ever sees redirects with ?company= or ?company_error=.
 */
export async function GET(req: Request, ctx: { params: Promise<{ provider: string }> }) {
  const { provider } = await ctx.params;
  const url = new URL(req.url);
  const cookie = (await cookies()).get(companyMailbox.cookie)?.value;
  const sp = url.searchParams;
  try {
    const actor = await authorize(await sessionToken(), "integrations.connect", await requestMeta());
    const r = await asActor(actor, (q) => companyMailbox.finish(q, actor, provider, {
      code: sp.get("code"), state: sp.get("state"), error: sp.get("error"), tenant: sp.get("tenant"), adminConsent: sp.get("admin_consent"), cookie }));
    if (r.ok && "next" in r) {
      const res = NextResponse.redirect(r.next.url, 303);
      res.cookies.set(companyMailbox.cookie, r.next.cookie, { ...clear, maxAge: companyMailbox.ttlMs / 1000 });
      return res;
    }
    const back = new URL(BACK, url);
    if (r.ok) back.searchParams.set("company", r.status);
    else back.searchParams.set("company_error", r.error);
    const res = NextResponse.redirect(back, 303);
    res.cookies.set(companyMailbox.cookie, "", clear);
    return res;
  } catch (e) {
    if (e instanceof UnauthenticatedError) return NextResponse.redirect(new URL("/sign-in", url), 303);
    if (e instanceof ForbiddenError) return new Response("Only the owner can connect the company’s email account.", { status: 403 });
    throw e;
  }
}
