/**
 * Starts connecting the signed-in person's own account (their phone system or calendar): remembers the attempt in an
 * encrypted cookie and sends them to the provider's sign-in page. Anyone who sells may connect their own account.
 */
import { NextResponse } from "next/server";
import { authorize } from "@/shared/security/guard";
import { requestMeta, sessionToken } from "@/shared/security/request-context";
import { ForbiddenError, UnauthenticatedError } from "@/platform/identity/errors";
import { OAUTH_COOKIE, STATE_TTL_MS, safeReturnTo, startConnect } from "@/platform/integrations";

export async function GET(req: Request, ctx: { params: Promise<{ provider: string }> }) {
  const { provider } = await ctx.params;
  const url = new URL(req.url);
  const returnTo = safeReturnTo(url.searchParams.get("returnTo"));
  try {
    const actor = await authorize(await sessionToken(), "sales.workspace", await requestMeta());
    const { url: signIn, cookie } = startConnect(actor, provider, returnTo);
    const res = NextResponse.redirect(signIn, 303);
    res.cookies.set(OAUTH_COOKIE, cookie, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: STATE_TTL_MS / 1000 });
    return res;
  } catch (e) {
    if (e instanceof UnauthenticatedError) return NextResponse.redirect(new URL("/sign-in", url), 303);
    if (e instanceof ForbiddenError) return new Response("You don’t have access to this.", { status: 403 });
    const back = new URL(returnTo, url);
    back.searchParams.set("connect_error", "unavailable");
    return NextResponse.redirect(back, 303);
  }
}
