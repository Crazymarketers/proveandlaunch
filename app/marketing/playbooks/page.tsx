/**
 * Page `/marketing/playbooks`. Permission checked on the server: `marketing.workspace` (via marketingPage; others see the restricted state).
 */

import type { Metadata } from "next";
import Link from "next/link";
import { can } from "@/modules/identity/permissions";
import { marketingPage } from "../page-guard";

export const metadata: Metadata = { title: "Playbooks" };

/**
 * Playbooks shared with sales. Approved buyer lists and playbooks come from the research-to-sales hand-off
 * (sales.approvedPlaybooks); until the first one is approved this shows how they get here.
 */
export default async function Playbooks() {
  const actor = (await marketingPage())!;
  if (!can(actor, "playbooks.read", { tenantId: actor.tenantId })) {
    return <section className="panel empty"><h1 className="h1">Playbooks aren’t part of your role</h1><span className="small">Ask the owner if you need them.</span></section>;
  }
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">Shared with sales</span><h1 className="display d-m">Playbooks</h1>
        <p className="lede">What marketing learned, turned into who to call and what to say. Sales sees these once a lead approves them.</p></div></div>
      <section className="panel empty">
        <h2 className="h2">No playbooks yet</h2>
        <span className="small" style={{ maxWidth: 440 }}>Run an experiment, send its buyer profile for approval, and the approved playbook appears here and in the sales app.</span>
        <Link className="btn lime" href="/marketing/research">Start research</Link>
      </section>
    </div>
  );
}
