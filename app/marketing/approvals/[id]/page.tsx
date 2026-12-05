/**
 * Page `/marketing/approvals/[id]`. Permission checked on the server: `marketing.workspace` (via marketingPage; others see the restricted state).
 */

import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import * as M from "@/modules/marketing";
import { whenWithTime } from "@/shared/format";
import { marketingPage } from "../../page-guard";
import { DecisionPanel } from "./DecisionPanel";

export const metadata: Metadata = { title: "Approval" };

const ACTION: Record<string, string> = { submitted: "Sent for approval", approved: "Approved", rejected: "Sent back", edited_approved: "Edited and approved", withdrawn: "Withdrawn" };
const show = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

/** One piece of work: what was sent, its history, and (for a lead or the owner who didn't send it) the decision. */
export default async function Approval({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const actor = (await marketingPage())!;
  const r = await M.approvalDetail(actor, id);
  if (!r.ok) notFound();
  const a = r.data;
  const shown = a.editedPayload ?? a.payload;
  const fields = Object.entries(shown);
  return (
    <div className="stack s28">
      <nav className="crumbs" aria-label="Breadcrumb"><Link href="/marketing/approvals">Approvals</Link></nav>
      <div className="ph"><div className="ph-l"><span className="eyebrow">{M.KIND_LABEL[a.kind]}</span><h1 className="display d-m">{a.title}</h1>
        <p className="lede">Sent by {a.submittedByName} · {whenWithTime(a.createdAt)}{a.credits ? ` · ${a.credits.toLocaleString("en-US")} credits` : ""}</p></div></div>
      <div className="split">
        <section className="panel" aria-labelledby="h-what">
          <div className="panel-h"><h2 className="h2" id="h-what">{a.editedPayload ? "As approved (edited)" : "What was sent"}</h2></div>
          {fields.length ? <div className="pad">{fields.map(([k, v]) => <div key={k} className="kv"><span>{k}</span><b style={{ whiteSpace: "pre-wrap", fontWeight: 500 }}>{show(v)}</b></div>)}</div>
            : <div className="panel empty" style={{ border: 0 }}><span className="small muted">Nothing more than the title.</span></div>}
          {a.note && <div className="pad small"><b>Note from {a.decidedByName}:</b> {a.note}</div>}
        </section>
        <DecisionPanel id={a.id} status={a.status} canDecide={a.canDecide} canEdit={a.canEdit} mine={a.submittedBy === actor.userId}
          fields={Object.fromEntries(fields.map(([k, v]) => [k, show(v)]))} decidedBy={a.decidedByName} />
      </div>
      <section className="panel" aria-labelledby="h-hist">
        <div className="panel-h"><h2 className="h2" id="h-hist">History</h2></div>
        <div className="list">{a.history.map((h, i) => (
          <div key={i} className="li"><span className="grow"><b>{ACTION[h.action]}</b><small>{h.byName} · {whenWithTime(h.at)}{h.note ? ` · “${h.note}”` : ""}</small></span></div>))}
        </div>
      </section>
    </div>
  );
}
