/**
 * The provider sends the person back here after they sign in. The code is swapped server-side; the tokens are stored
 * encrypted for this person only. The browser only ever sees a redirect with ?connected= or ?connect_error=.
 */
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { authorize, asActor } from "@/shared/security/guard";
import { requestMeta, sessionToken } from "@/shared/security/request-context";
import { ForbiddenError, UnauthenticatedError } from "@/platform/identity/errors";
import { OAUTH_COOKIE, afterUserConnect, finishConnect } from "@/platform/integrations";

export async function GET(req: Request, ctx: { params: Promise<{ provider: string }> }) {
  const { provider } = await ctx.params;
  const url = new URL(req.url);
  const jar = await cookies();
  const cookie = jar.get(OAUTH_COOKIE)?.value;
  try {
    const actor = await authorize(await sessionToken(), "sales.workspace", await requestMeta());
    const r = await asActor(actor, (q) => finishConnect(q, actor, provider, {
      code: url.searchParams.get("code"), state: url.searchParams.get("state"), error: url.searchParams.get("error"), cookie }));
    const back = new URL(r.returnTo, url);
    if (r.ok) {
      // Provider-side setup that needs the connection saved first (e.g. webhook subscriptions the provider validates at once).
      const setup = await afterUserConnect(actor, provider).catch(() => "pending" as const);
      back.searchParams.set("connected", provider);
      if (setup === "pending") back.searchParams.set("setup", "pending");
    } else back.searchParams.set("connect_error", r.error);
    const res = NextResponse.redirect(back, 303);
    res.cookies.set(OAUTH_COOKIE, "", { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 0 });
    return res;
  } catch (e) {
    if (e instanceof UnauthenticatedError) return NextResponse.redirect(new URL("/sign-in", url), 303);
    if (e instanceof ForbiddenError) return new Response("You don’t have access to this.", { status: 403 });
    throw e;
  }
}
