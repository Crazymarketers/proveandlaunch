/**
 * Route `/api/company-mail/[provider]/start`: the owner starts connecting the company's Google Workspace or
 * Microsoft 365 mail. Permission checked on the server: `integrations.connect`.
 */
import { NextResponse } from "next/server";
import { authorize } from "@/shared/security/guard";
import { requestMeta, sessionToken } from "@/shared/security/request-context";
import { ForbiddenError, UnauthenticatedError } from "@/platform/identity/errors";
import { companyMailbox } from "@/platform/integrations";

/** Where the owner comes back to: Sales setup → Email & deliverability. */
const BACK = "/app/sales/setup/email";

/**
 * Starts connecting the business's company email account (Google Workspace or Microsoft 365). Owner only, checked here
 * and again in the integrations module. Remembers the attempt in an encrypted cookie bound to the owner, the business
 * and the provider, then sends them to the provider's own sign-in page.
 */
export async function GET(req: Request, ctx: { params: Promise<{ provider: string }> }) {
  const { provider } = await ctx.params;
  const url = new URL(req.url);
  try {
    const actor = await authorize(await sessionToken(), "integrations.connect", await requestMeta());
    const { url: signIn, cookie } = await companyMailbox.start(actor, provider);
    const res = NextResponse.redirect(signIn, 303);
    res.cookies.set(companyMailbox.cookie, cookie, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: companyMailbox.ttlMs / 1000 });
    return res;
  } catch (e) {
    if (e instanceof UnauthenticatedError) return NextResponse.redirect(new URL("/sign-in", url), 303);
    if (e instanceof ForbiddenError) return new Response("Only the owner can connect the company’s email account.", { status: 403 });
    const back = new URL(BACK, url);
    back.searchParams.set("company_error", "unavailable");
    return NextResponse.redirect(back, 303);
  }
}
