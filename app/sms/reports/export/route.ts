/**
 * Route `GET /sms/reports/export`. Permission checked on the server: `sms.send` (the same rows the person sees on the
 * Reports page, under the same row-level security, with the same filters from the address).
 *
 * `format` is csv (the default), xlsx or pdf (a printable summary; BetaSMS spec phase 4b); `part` picks a piece of
 * 50,000 messages when the report is bigger. A download holds people's numbers and texts, so it is audited
 * (sms.report_exported) and never cached. A route rather than a server action, so the browser saves a file and the
 * filters stay in a link people can share inside the business (the link a scheduled report email carries too; the
 * person still has to be signed in).
 */

import { authorize } from "@/shared/security/guard";
import { requestMeta, sessionToken } from "@/shared/security/request-context";
import { ForbiddenError, UnauthenticatedError } from "@/platform/identity/errors";
import { FeatureOff, REPORT_FORMATS, smsReportFile, type ReportFormat } from "@/products/messaging/messaging";

export const dynamic = "force-dynamic";

/** Sends the file, or a plain 401/403/429 (a download has no page to show the permission-denied state on). */
export async function GET(req: Request): Promise<Response> {
  const meta = await requestMeta();
  let actor;
  try { actor = await authorize(await sessionToken(), "sms.send", meta); }
  catch (e) {
    if (e instanceof UnauthenticatedError) return new Response("Sign in to download this report.", { status: 401 });
    if (e instanceof ForbiddenError) return new Response("Your role can’t download SMS reports.", { status: 403 });
    throw e;
  }
  const params = Object.fromEntries(new URL(req.url).searchParams.entries());
  const format: ReportFormat = (REPORT_FORMATS as readonly string[]).includes(params.format) ? params.format as ReportFormat : "csv";
  let file;
  // The super admin can switch downloads off for a business (migration 0098).
  try { file = await smsReportFile(actor, params, format, meta); }
  catch (e) { if (e instanceof FeatureOff) return new Response(e.message, { status: 403 }); throw e; }
  if (file === null) return new Response("You’ve downloaded 10 reports in the last hour. Try again in a little while, or narrow the dates on the Reports page.", { status: 429, headers: { "Retry-After": "600" } });
  return new Response(file.body as BodyInit, { headers: {
    "Content-Type": file.type,
    // The name is built on the server from dates and numbers only, so it needs no escaping.
    "Content-Disposition": `attachment; filename="${file.name}"`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  } });
}
