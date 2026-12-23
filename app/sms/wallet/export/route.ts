/**
 * Route `GET /sms/wallet/export`. Permission checked on the server: `billing.manage` (the owner).
 *
 * The wallet history as CSV for a date range (BetaSMS spec: transaction reports). A route rather than a server action
 * so the browser saves a file. Audited (wallet.history_exported) and never cached, as it is the business's money record.
 */

import { authorize } from "@/shared/security/guard";
import { requestMeta, sessionToken } from "@/shared/security/request-context";
import { ForbiddenError, UnauthenticatedError } from "@/platform/identity/errors";
import { FeatureOff, walletCsv } from "@/products/messaging/messaging";

export const dynamic = "force-dynamic";

const day = (s: string | null) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) ? new Date(`${s}T00:00:00Z`) : null);

/** Sends the CSV, or a plain 401/403. `from` and `to` are optional dates (YYYY-MM-DD); `to` includes that day. */
export async function GET(req: Request): Promise<Response> {
  const meta = await requestMeta();
  let actor;
  try { actor = await authorize(await sessionToken(), "billing.manage", meta); }
  catch (e) {
    if (e instanceof UnauthenticatedError) return new Response("Sign in to download your wallet history.", { status: 401 });
    if (e instanceof ForbiddenError) return new Response("Only the owner can download the wallet history.", { status: 403 });
    throw e;
  }
  const u = new URL(req.url).searchParams;
  const from = day(u.get("from"));
  const toDay = day(u.get("to"));
  const to = toDay ? new Date(toDay.getTime() + 86_400_000) : null;
  let csv: string;
  // The super admin can switch downloads off for a business (migration 0098).
  try { csv = await walletCsv(actor, meta, from, to); }
  catch (e) { if (e instanceof FeatureOff) return new Response(e.message, { status: 403 }); throw e; }
  return new Response(csv, { headers: {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="wallet-${new Date().toISOString().slice(0, 10)}.csv"`,
    "Cache-Control": "no-store",
  } });
}
