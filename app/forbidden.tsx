/**
 * The app-wide permission-denied (403) page.
 */

import Link from "next/link";
import { headers } from "next/headers";
import { PermissionDenied } from "@/components/ui/States";
import { partPathAllowed } from "@/platform/identity/parts";
import { getSession } from "@/platform/identity/sessions";
import { sessionToken } from "@/shared/security/request-context";

/** Rendered when requireActor() calls forbidden(): the server decided, the UI only reflects it. */
export default async function Forbidden() {
  const me = await getSession(await sessionToken()).catch(() => null);
  // Set by proxy.ts on every request, never by the browser. Only picks the words; access was already refused.
  const path = (await headers()).get("x-path") ?? "";
  const inConsole = /^\/console(\/|$)/.test(path);
  return (
    <div className="pc" style={{ minHeight: "100vh", padding: "40px 16px", background: "#F8F7F4" }}>
      <main id="main">
        {me?.role === "super_admin" && inConsole ? (
          // A staff account limited by its staff role (migration 0098): it was refused a console page, not a business one.
          <div className="panel empty" style={{ margin: "40px auto", maxWidth: 560 }}>
            <span className="eyebrow">Not in your staff role</span>
            <h1 className="h1">Your staff role doesn’t include this page.</h1>
            <p className="small">Ask a full admin to add it to your role under Staff &amp; sign-out.</p>
            <Link className="btn lime" href="/console">Go to overview</Link>
          </div>
        ) : me?.role === "super_admin" ? (
          // Staff opening a business page: say so, and send them back to the console instead of to staff sign-in.
          <div className="panel empty" style={{ margin: "40px auto", maxWidth: 560 }}>
            <span className="eyebrow">Business accounts only</span>
            <h1 className="h1">This page belongs to a business account.</h1>
            <p className="small">You’re signed in as platform staff. Open the business from the console to see its details.</p>
            <Link className="btn lime" href="/console/businesses">Go to businesses</Link>
          </div>
        ) : me && !partPathAllowed(me.partsOff, path) ? (
          // Switched off by the super admin, their reseller or their owner (decision 0007). It can come back any time.
          <div className="panel empty" style={{ margin: "40px auto", maxWidth: 560 }}>
            <span className="eyebrow">Not switched on</span>
            <h1 className="h1">This part isn’t switched on for you.</h1>
            <p className="small">{me.role === "owner" ? "Contact support if your business needs it." : "Ask your owner if you need it."} Nothing you saved in it is lost.</p>
            <Link className="btn lime" href="/">Back to your workspace</Link>
          </div>
        ) : me && !inConsole ? (
          // Someone in a business opening another department's page. The console's words would make no sense to them.
          <div className="panel empty" style={{ margin: "40px auto", maxWidth: 560 }}>
            <span className="eyebrow">Not in your role</span>
            <h1 className="h1">Your role doesn’t include this page.</h1>
            <p className="small">{me.role === "owner" ? "It isn’t part of what your business has. Open Billing to see your plan, or contact support." : "Ask your owner if you need something from it."}</p>
            <Link className="btn lime" href="/">Back to your workspace</Link>
          </div>
        ) : <PermissionDenied />}
      </main>
    </div>
  );
}
