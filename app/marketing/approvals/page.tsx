/**
 * Page `/marketing/approvals`. Permission checked on the server: `marketing.workspace` (via marketingOnly; anyone else gets a 403).
 */

import type { Metadata } from "next";
import { PartLink as Link } from "@/components/parts/PartLink";
import * as M from "@/products/launch/marketing";
import { can } from "@/platform/identity/permissions";
import { ago } from "@/shared/format";
import { data, marketingOnly } from "../page-guard";

export const metadata: Metadata = { title: "Approvals" };

const STATUS: Record<M.Status, [string, string]> = { pending: ["Waiting", "st warn"], approved: ["Approved", "st ok"], rejected: ["Sent back", "st bad"], withdrawn: ["Withdrawn", "st"] };
type Row = M.ApprovalRow & { submittedByName: string; decidedByName: string | null };

/**
 * A waiting item shows how long it has waited, marked overdue after a day; after three days the owner is asked to step in
 * (docs/industry/marketing/RULES.md). Decided items show their outcome.
 */
function Status({ a }: { a: Row }) {
  if (a.status !== "pending") return <span className={STATUS[a.status][1]}>{STATUS[a.status][0]}</span>;
  const w = M.waiting(a.createdAt);
  return <span className="stack s4"><span className={w.overdue ? "st bad" : "st warn"}>{w.label}</span>{w.escalate && <small className="muted">Ask the owner to decide</small>}</span>;
}

function Table({ rows, who }: { rows: Row[]; who: "submitter" | "decider" }) {
  return (
    <div className="tbl-wrap" role="region" aria-label={who === "submitter" ? "Waiting for a decision" : "Decided"} tabIndex={0}>
      <table className="tbl">
        <thead><tr><th>What</th><th>Type</th><th>{who === "submitter" ? "Sent by" : "Decided by"}</th><th>When</th><th>Status</th></tr></thead>
        <tbody>{rows.map((a) => (
          <tr key={a.id}>
            <td><Link href={`/marketing/approvals/${a.id}`}>{a.title}</Link></td>
            <td>{M.KIND_LABEL[a.kind]}</td>
            <td>{who === "submitter" ? a.submittedByName : a.decidedByName ?? "—"}</td>
            <td className="muted">{ago(a.decidedAt ?? a.createdAt)}</td>
            <td><Status a={a} /></td>
          </tr>))}
        </tbody>
      </table>
    </div>
  );
}

/** Leads and the owner: the approvals inbox, then decided work. Members: what they sent and where it stands. */
export default async function Approvals() {
  const actor = await marketingOnly();
  const t = { tenantId: actor.tenantId };
  const decides = can(actor, "marketing.approve", t);
  const submits = can(actor, "marketing.submit", t);
  const [inbox, done, mine] = await Promise.all([
    decides ? M.inbox(actor).then(data) : Promise.resolve([] as Row[]),
    decides ? M.decided(actor).then(data) : Promise.resolve([] as Row[]),
    submits ? M.mySubmissions(actor).then(data) : Promise.resolve([] as Row[]),
  ]);

  return (
    <div className="stack s28">
      <div className="ph">
        <div className="ph-l"><span className="eyebrow">Marketing</span><h1 className="display d-m">Approvals</h1>
          <p className="lede">{decides ? "Ad copy, buyer profiles, campaigns and extra paid rounds wait here for a lead. You never decide your own work." : "Anything that leaves marketing needs a marketing lead’s yes. Here’s where yours stands."}</p></div>
        {submits && <div className="ph-r"><Link className="btn lime" href="/marketing/campaigns">Send a campaign draft</Link></div>}
      </div>

      {decides && (
        <section className="stack" aria-labelledby="h-inbox">
          <h2 className="h2" id="h-inbox">Waiting for you</h2>
          {inbox.length ? <Table rows={inbox} who="submitter" /> : <div className="panel empty"><b>Nothing waiting</b><span className="small muted">When someone in marketing sends work, it appears here and you’re told in Updates.</span></div>}
        </section>
      )}

      {submits && (
        <section className="stack" aria-labelledby="h-mine">
          <h2 className="h2" id="h-mine">You sent</h2>
          {mine.length ? <Table rows={mine} who="decider" /> : <div className="panel empty"><b>You haven’t sent anything yet</b><span className="small muted">Send ad copy or a buyer profile from an experiment, or a campaign draft from Campaigns.</span><Link className="btn ghost sm" href="/marketing/campaigns">Open campaigns</Link></div>}
        </section>
      )}

      {decides && done.length > 0 && (
        <section className="stack" aria-labelledby="h-done">
          <h2 className="h2" id="h-done">Decided</h2>
          <Table rows={done} who="decider" />
        </section>
      )}
    </div>
  );
}
