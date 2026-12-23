/**
 * Route `GET /console/sms/kyc/paper/[id]`. Permission checked on the server: `business.manage_all`.
 *
 * Opens one ID check paper for review. A route so the browser shows or saves the file; every opening is audited
 * (kyc.paper_opened) in platform/identity/kyc.ts. The file is served as an attachment with nosniff and a sandboxing
 * CSP, so a crafted PDF or image can't run anything on the console's address, and is never cached.
 */

import { authorize } from "@/shared/security/guard";
import { requestMeta, sessionToken } from "@/shared/security/request-context";
import { ForbiddenError, UnauthenticatedError } from "@/platform/identity/errors";
import { openKycPaper } from "@/platform/identity/kyc";

export const dynamic = "force-dynamic";

/** Sends the paper, or a plain 401/403/404. */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const meta = await requestMeta();
  let actor;
  try { actor = await authorize(await sessionToken(), "business.manage_all", meta); }
  catch (e) {
    if (e instanceof UnauthenticatedError) return new Response("Sign in to open this paper.", { status: 401 });
    if (e instanceof ForbiddenError) return new Response("Your staff role can’t open ID check papers.", { status: 403 });
    throw e;
  }
  const paper = await openKycPaper(actor, meta, (await ctx.params).id);
  if (!paper) return new Response("That paper no longer exists.", { status: 404 });
  const ext = paper.mime === "application/pdf" ? "pdf" : paper.mime === "image/png" ? "png" : "jpg";
  return new Response(new Uint8Array(paper.bytes), { headers: {
    "Content-Type": paper.mime,
    // Our own file name, not the business's, so nothing they typed reaches a header.
    "Content-Disposition": `attachment; filename="id-check-paper.${ext}"`,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "Cache-Control": "no-store",
  } });
}
