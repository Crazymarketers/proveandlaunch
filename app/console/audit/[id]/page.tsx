/**
 * Page `/console/audit/[id]`. Permission checked on the server: `audit.read_all`.
 */

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "next/link";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { auditEntry } from "@/platform/admin/console";
import { whenWithTime } from "@/shared/format";

export const metadata: Metadata = { title: "Audit entry" };

const KIND: Record<string, string> = { Staff: "Platform", Business: "Business", System: "System" };

/** Design: flow-sa-22-auditevent. Read-only: entries can't be changed or deleted. */
export default async function AuditEntry({ params }: PageProps<"/console/audit/[id]">) {
  const { id } = await params;
  const actor = await requireActor("audit.read_all");
  const e = await withPlatform({ userId: actor.userId }, (q) => auditEntry(q, id));
  if (!e) notFound();
  const r = e.row;
  const field = r.field === "—" ? "Value" : r.field;
  const details: [string, string][] = [["Who", r.who], ["Type", KIND[r.kind]], ["When", whenWithTime(r.at)], ["Reason", r.reason], ["From", r.ip], ["Entry", r.id]];
  const nav = (to: string | null, label: string) => to
    ? <Link className="btn ghost" href={`/console/audit/${to}`}>{label}</Link>
    : <button type="button" className="btn ghost" disabled aria-disabled="true">{label}</button>;

  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb"><Link href="/console/audit">Audit log</Link></nav>
      <div className="ph"><div className="ph-l"><span className="eyebrow">{whenWithTime(r.at)} · {KIND[r.kind]}</span><h1 className="display d-m">{r.action}</h1>
        <p className="lede">{r.tenantId ? <Link href={`/console/businesses/${r.tenantId}`}>{r.business}</Link> : r.business}</p></div>
        <div className="ph-r">{nav(e.newerId, "Show newer")}{nav(e.olderId, "Show older")}</div></div>
      <div className="split">
        <div className="stack">
          <div className="diff">
            <div className="stack s4"><span className="eyebrow">Before · {field}</span><b className="h2">{r.before}</b></div>
            <div className="stack s4"><span className="eyebrow">After · {field}</span><b className="h2">{r.after}</b></div>
          </div>
          <section className="panel"><div className="panel-h"><h2 className="h2">Details</h2></div><div className="pad">
            {details.map(([l, v]) => <div className="kv" key={l}><span>{l}</span><b translate={l === "From" || l === "Entry" ? "no" : undefined}>{v}</b></div>)}</div></section>
        </div>
        <section className="panel"><div className="panel-h"><h2 className="h2">Same business</h2></div><div className="list">
          {e.related.length ? e.related.map((x) => (
            <Link className="li btnli" key={x.id} href={`/console/audit/${x.id}`} style={{ textDecoration: "none" }}>
              <span className="grow"><b className="small">{x.action}</b><small>{x.who}</small></span><span className="tiny muted">{whenWithTime(x.at)}</span></Link>))
            : <div className="empty"><span className="small">{r.tenantId ? "Nothing else recorded for this business." : "This entry covers all businesses."}</span></div>}
        </div></section>
      </div>
    </>
  );
}
