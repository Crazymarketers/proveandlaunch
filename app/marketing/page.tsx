/**
 * Page `/marketing`. Permission checked on the server: `marketing.workspace` (via marketingHome; research-only roles go to research, others get a 403).
 */

import type { Metadata } from "next";
import { PartLink as Link } from "@/components/parts/PartLink";
import * as M from "@/products/launch/marketing";
import { can } from "@/platform/identity/permissions";
import { ago, dayMonth, num } from "@/shared/format";
import { data, marketingHome } from "./page-guard";
import { BudgetPanel } from "./BudgetPanel";
import { Notifications } from "./Notifications";

export const metadata: Metadata = { title: "Marketing" };

const NOTE: Record<string, string> = { approval_waiting: "Waiting for your decision", approved: "Approved", rejected: "Sent back with a note", edited_approved: "Edited and approved" };

/** Marketing overview: what's waiting, this month's research budget, and what sales is hearing (totals only). */
export default async function MarketingHome() {
  const actor = await marketingHome();
  const t = { tenantId: actor.tenantId };
  const decides = can(actor, "marketing.approve", t);
  const [budget, waiting, notes, insight, mine] = await Promise.all([
    M.budget(actor).then(data), M.inboxCount(actor).then(data), M.notifications(actor).then(data),
    M.salesInsight(actor, { days: 30 }).then(data), can(actor, "marketing.submit", t) ? M.mySubmissions(actor).then(data) : Promise.resolve([]),
  ]);
  const pendingMine = mine.filter((a) => a.status === "pending").length;
  const unread = notes.filter((n) => !n.read);
  const top = insight.enough ? [...insight.outcomes].sort((a, b) => b.pct - a.pct)[0] : null;

  return (
    <div className="stack s28">
      <section className="band" style={{ minHeight: 0, gridTemplateColumns: "minmax(0,1fr)" }}>
        <div className="band-copy">
          <span className="eyebrow">Test it · sell it · learn from it</span>
          <h1 className="display d-l" style={{ whiteSpace: "pre-line" }}>
            {decides && waiting ? `${waiting} ${waiting === 1 ? "thing is" : "things are"}\nwaiting for you.` : "Test the idea\nbefore sales sells it."}
          </h1>
          <p className="lead-p">{decides
            ? "Nothing leaves marketing without a lead’s yes. Approved buyer profiles and playbooks go straight to sales."
            : "Run research, then send ad copy, buyer profiles and campaigns to a marketing lead. You’ll hear back here."}</p>
          <div className="row">
            {decides && waiting ? <Link className="btn lime" href="/marketing/approvals">Review what’s waiting</Link>
              : <Link className="btn lime" href="/marketing/research">Start research</Link>}
            <Link className="btn ghost" href="/marketing/approvals">{decides ? "Open approvals" : "Your submissions"}</Link>
          </div>
        </div>
      </section>

      <div className="kpis k4">
        <Link className="kpi btnk" href="#budget" style={{ textDecoration: "none" }}><span className="eyebrow">Research budget left</span><b>{budget.left === null ? "No limit" : num(budget.left)}</b><span className="delta">{budget.limit === null ? "The business wallet still applies" : `of ${num(budget.limit)} · resets ${dayMonth(budget.resetsOn)}`}</span></Link>
        <div className="kpi"><span className="eyebrow">Spent this month</span><b>{num(budget.spent)}</b><span className="delta">research credits</span></div>
        <Link className="kpi btnk" href="/marketing/approvals" style={{ textDecoration: "none" }}><span className="eyebrow">{decides ? "Waiting for you" : "Waiting for a lead"}</span><b>{decides ? waiting : pendingMine}</b><span className="delta">{decides ? "never your own work" : "of your submissions"}</span></Link>
        <div className="kpi"><span className="eyebrow">Top sales outcome</span><b>{top ? `${top.pct}%` : "—"}</b><span className="delta">{top ? top.label.toLowerCase() : "not enough outcomes yet"}</span></div>
      </div>

      <div className="split">
        <section className="panel" aria-labelledby="p-insight">
          <div className="panel-h"><h2 className="h2" id="p-insight">What sales is hearing</h2><span className="small muted">Last 30 days · totals only</span></div>
          {insight.enough ? (
            <div className="pad stack">
              {insight.outcomes.map((o) => (
                <div key={o.outcome} className="kv"><span>{o.label}</span><b className="num">{o.pct}%<span className="muted" style={{ fontWeight: 400 }}> · {o.n}</span></b></div>
              ))}
              <span className="small muted">From {num(insight.total)} tagged calls, emails, texts and meetings. You never see a single conversation, only the totals.</span>
            </div>
          ) : (
            <div className="panel empty" style={{ border: 0 }}><b>Not enough outcomes yet</b><span className="small muted">Totals appear once sales has tagged {insight.minimum} conversations, so no single deal can be picked out. {insight.total ? `${insight.total} so far.` : ""}</span></div>
          )}
        </section>
        <BudgetPanel limit={budget.limit} spent={budget.spent} left={budget.left} resets={dayMonth(budget.resetsOn)} canSet={can(actor, "marketing.budget.set", t)} />
      </div>

      <section className="panel" aria-labelledby="p-notes">
        <div className="panel-h"><h2 className="h2" id="p-notes">Updates</h2>{unread.length > 0 && <Notifications />}</div>
        {notes.length ? (
          <div className="list">{notes.slice(0, 10).map((n) => (
            <Link key={n.id} className="li btnli" href={`/marketing/approvals/${n.approvalId}`} style={{ textDecoration: "none", color: "#111" }}>
              <span className="grow"><b>{n.title}</b><small>{NOTE[n.kind]} · {ago(n.at)}</small></span>
              {!n.read && <span className="tag lime">New</span>}
            </Link>))}
          </div>
        ) : <div className="panel empty" style={{ border: 0 }}><b>No updates yet</b><span className="small muted">{decides ? "You’ll see new work to review here." : "You’ll hear here when a lead approves or sends back your work."}</span></div>}
      </section>
    </div>
  );
}
