/**
 * Page `/marketing/campaigns`. Permission checked on the server: `marketing.workspace` (via marketingPage; others see the restricted state).
 */

import type { Metadata } from "next";
import Link from "next/link";
import * as M from "@/modules/marketing";
import { can } from "@/modules/identity/permissions";
import { ago } from "@/shared/format";
import { data, marketingPage } from "../page-guard";
import { CampaignForm } from "./CampaignForm";

export const metadata: Metadata = { title: "Campaigns" };

/** Campaign drafts: members and leads write one and send it to a lead; nothing goes out until it's approved. */
export default async function Campaigns() {
  const actor = (await marketingPage())!;
  const t = { tenantId: actor.tenantId };
  const submits = can(actor, "marketing.submit", t);
  const all = can(actor, "marketing.approve", t)
    ? [...data(await M.inbox(actor)), ...data(await M.decided(actor)), ...(submits ? data(await M.mySubmissions(actor)) : [])]
    : data(await M.mySubmissions(actor));
  const seen = new Set<string>();
  const drafts = all.filter((a) => a.kind === "campaign_draft" && !seen.has(a.id) && seen.add(a.id));
  const label = { pending: "Waiting", approved: "Approved", rejected: "Sent back", withdrawn: "Withdrawn" } as const;
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">Marketing</span><h1 className="display d-m">Campaigns</h1>
        <p className="lede">Write the campaign, send it to a marketing lead. Nothing is published from here until it’s approved.</p></div></div>
      <div className="split">
        <section className="panel" aria-labelledby="h-drafts">
          <div className="panel-h"><h2 className="h2" id="h-drafts">Drafts</h2></div>
          {drafts.length ? (
            <div className="list">{drafts.map((d) => (
              <Link key={d.id} className="li btnli" href={`/marketing/approvals/${d.id}`} style={{ textDecoration: "none", color: "#111" }}>
                <span className="grow"><b>{d.title}</b><small>{d.submittedByName} · {ago(d.createdAt)}</small></span>
                <span className={"st " + (d.status === "approved" ? "ok" : d.status === "pending" ? "warn" : d.status === "rejected" ? "bad" : "")}>{label[d.status]}</span>
              </Link>))}
            </div>
          ) : <div className="panel empty" style={{ border: 0 }}><b>No campaign drafts yet</b><span className="small muted">{submits ? "Write the first one here. A lead approves it before it goes anywhere." : "Drafts from your marketing team appear here."}</span></div>}
        </section>
        {submits ? <CampaignForm /> : (
          <section className="panel"><div className="panel-h"><h2 className="h2">Who writes campaigns</h2></div>
            <div className="pad small muted">Your marketing leads and members write drafts. You can approve them from Approvals.</div></section>
        )}
      </div>
    </div>
  );
}
