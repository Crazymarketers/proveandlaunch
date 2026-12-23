/**
 * Page `/marketing/account`. Permission checked on the server: `marketing.workspace` (via marketingPage; the layout shows
 * everyone else the restricted state). The marketing lead's and member's own sign-in settings, which until now had no
 * page in the marketing workspace. Same card style as Security on My profile (sales, 3.16); nothing restyled.
 *
 * States: loading and error come from the marketing layout's loading.tsx and error.tsx; permission denied from the layout;
 * "off" is the empty state (status only, nothing to turn off); "on" shows the one action.
 */

import type { Metadata } from "next";
import { forbidden } from "next/navigation";
import { roleLabel } from "@/platform/identity/permissions";
import { myTwoStep } from "@/platform/identity/two-step";
import { TwoStepOff } from "@/components/ui/TwoStepOff";
import { twoStepLabel } from "@/components/ui/two-step-label";
import { marketingPage } from "../page-guard";

export const metadata: Metadata = { title: "My account" };

export default async function MarketingAccount() {
  const actor = await marketingPage();
  if (!actor) forbidden();
  const twoStep = await myTwoStep(actor);
  return (
    <div className="stack s20">
      <div className="pg-h"><span className="eyebrow">{roleLabel(actor.role)}</span><h1>My account</h1><p>How you sign in. Only you can change this.</p></div>
      <section className="card" aria-labelledby="sec-h" style={{ maxWidth: 560 }}>
        <h2 id="sec-h">Security</h2>
        <div className="rule-row"><span className="small">Two-step sign-in</span><span className={twoStep.on ? "tag ok" : "tag ghost"}>{twoStepLabel(twoStep)}</span></div>
        {twoStep.on
          ? <span style={{ alignSelf: "flex-start" }}><TwoStepOff status={twoStep} /></span>
          : <p className="small muted" style={{ margin: 0 }}>{twoStep.required ? "Your business needs two-step sign-in, so you’ll set it up the next time you sign in." : "You sign in with your password only."}</p>}
      </section>
    </div>
  );
}
