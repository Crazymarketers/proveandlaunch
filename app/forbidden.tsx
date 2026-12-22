/**
 * The app-wide permission-denied (403) page.
 */

import Link from "next/link";
import { headers } from "next/headers";
import { PermissionDenied } from "@/components/ui/States";
import { getSession } from "@/modules/identity/sessions";
import { sessionToken } from "@/shared/security/request-context";

/** Rendered when requireActor() calls forbidden(): the server decided, the UI only reflects it. */
export default async function Forbidden() {
  const me = await getSession(await sessionToken()).catch(() => null);
  // Set by proxy.ts on every request, never by the browser. Only picks the words; access was already refused.
  const inConsole = /^\/console(\/|$)/.test((await headers()).get("x-path") ?? "");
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
        ) : <PermissionDenied />}
      </main>
    </div>
  );
}
