/**
 * A partner sends the super admin back here after "Sign in with <partner>" on Console → Integrations. The code is swapped
 * server-side and the tokens are stored encrypted (platform/integrations/platform-oauth.ts). The browser only ever sees a
 * redirect back to the partner's console page with ?signed_in=1 or ?sign_in_error=<reason>. Super admin only.
 */
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { authorize } from "@/shared/security/guard";
import { requestMeta, sessionToken } from "@/shared/security/request-context";
import { ForbiddenError, UnauthenticatedError } from "@/platform/identity/errors";
import { CONSOLE_OAUTH_COOKIE, finishPlatformSignIn } from "@/platform/integrations";

export async function GET(req: Request, ctx: { params: Promise<{ provider: string }> }) {
  const { provider } = await ctx.params;
  const url = new URL(req.url);
  const cookie = (await cookies()).get(CONSOLE_OAUTH_COOKIE)?.value;
  try {
    const meta = await requestMeta();
    const actor = await authorize(await sessionToken(), "integrations.manage", meta);
    const r = await finishPlatformSignIn(actor, meta, provider, {
      code: url.searchParams.get("code"), state: url.searchParams.get("state"), error: url.searchParams.get("error"), cookie });
    // Only our own console page, for a provider key we just looked up: never an address taken from the request.
    const back = new URL(`/console/integrations/${encodeURIComponent(provider)}`, url);
    if (r.ok) back.searchParams.set("signed_in", "1"); else back.searchParams.set("sign_in_error", r.error);
    const res = NextResponse.redirect(back, 303);
    res.cookies.set(CONSOLE_OAUTH_COOKIE, "", { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 0 });
    return res;
  } catch (e) {
    if (e instanceof UnauthenticatedError) return NextResponse.redirect(new URL("/staff-sign-in", url), 303);
    if (e instanceof ForbiddenError) return new Response("You don’t have access to this.", { status: 403 });
    throw e;
  }
}
