/**
 * Route `GET /sms/reports/export`. Permission checked on the server: `sms.send` (the same rows the person sees on the
 * Reports page, under the same row-level security, with the same filters from the address).
 *
 * A download holds people's numbers and texts, so it is audited (sms.report_exported) and never cached. A route
 * rather than a server action, so the browser saves a file and the filters stay in a link people can share inside
 * the business.
 */

import { authorize } from "@/shared/security/guard";
import { requestMeta, sessionToken } from "@/shared/security/request-context";
import { ForbiddenError, UnauthenticatedError } from "@/modules/identity/errors";
import { FeatureOff, smsReportCsv } from "@/modules/messaging";

export const dynamic = "force-dynamic";

/** Sends the CSV, or a plain 401/403 (a download has no page to show the permission-denied state on). */
export async function GET(req: Request): Promise<Response> {
  const meta = await requestMeta();
  let actor;
  try { actor = await authorize(await sessionToken(), "sms.send", meta); }
  catch (e) {
    if (e instanceof UnauthenticatedError) return new Response("Sign in to download this report.", { status: 401 });
    if (e instanceof ForbiddenError) return new Response("Your role can’t download SMS reports.", { status: 403 });
    throw e;
  }
  const filters = Object.fromEntries(new URL(req.url).searchParams.entries());
  let csv: string | null;
  // The super admin can switch downloads off for a business (migration 0098).
  try { csv = await smsReportCsv(actor, filters, meta); }
  catch (e) { if (e instanceof FeatureOff) return new Response(e.message, { status: 403 }); throw e; }
  if (csv === null) return new Response("You’ve downloaded 10 reports in the last hour. Try again in a little while, or narrow the dates on the Reports page.", { status: 429, headers: { "Retry-After": "600" } });
  const day = new Date().toISOString().slice(0, 10);
  return new Response(csv, { headers: {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="sms-report-${day}.csv"`,
    "Cache-Control": "no-store",
  } });
}
