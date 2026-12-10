"use client";
/**
 * Console audit log view (client): filters, one page of entries, the page controls and the CSV export.
 *
 * Ten entries a page (2026-12-08). The server filters and pages in the database; this view only keeps the filters in
 * the address. Changing a filter goes back to page 1; typing in the search waits a moment before asking the server.
 */

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import { useToast } from "@/components/ui/Toast";
import { auditHref, badRange, type AuditFilter, type AuditKind, type AuditPeriod } from "@/modules/admin/audit-filter";
import { num } from "@/shared/format";
import { exportAudit } from "../actions";

/** What the audit page passes in: one page of rows, the filters it was read with, and the counts. */
export type AuditProps = {
  /** Entries in the whole log, whatever the filters. */
  all: number;
  /** Entries that match the filters. */
  total: number;
  page: number;
  pages: number;
  filter: AuditFilter;
  orgs: { id: string; name: string }[];
  rows: { id: string; at: string; w: string; who: string; kind: AuditKind; action: string; business: string; tenantId: string | null; reason: string; ip: string; change: string }[];
};

const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

/** Renders the audit log with its filters and page controls. */
export function AuditView({ all, total, page, pages, filter, orgs, rows }: AuditProps) {
  const { run } = useRun();
  const toast = useToast();
  const router = useRouter();
  const [loading, startLoading] = useTransition();
  const { ask, dialog } = useConfirm();
  const [q, setQ] = useState(filter.q ?? "");
  const kind = filter.kind ?? "All";
  const org = filter.tenantId ?? "";
  const period: AuditPeriod = filter.period ?? "All time";
  const [from, setFrom] = useState(filter.from ?? today());
  const [to, setTo] = useState(filter.to ?? today());
  const bad = badRange({ period, from, to });
  /** Opens page 1 (or `toPage`) with these filters. The browser's time zone goes along for "Today" and dates. */
  const go = (f: AuditFilter, toPage = 1) => startLoading(() => router.replace(auditHref({ ...f, tz: new Date().getTimezoneOffset() }, toPage), { scroll: false }));
  const current: AuditFilter = { q, kind, tenantId: org || null, period, ...(period === "Custom" ? { from, to } : {}) };
  const set = (patch: Partial<AuditFilter>) => go({ ...current, ...patch });

  // The search waits 300 ms after the last key before it asks the server.
  const typed = useRef(false);
  useEffect(() => {
    if (!typed.current) return;
    const t = setTimeout(() => go(current), 300);
    return () => clearTimeout(t);
  }, [q]); // eslint-disable-line react-hooks/exhaustive-deps
  const clear = () => { typed.current = false; setQ(""); go({}); };
  // Page links keep the filters the server used (including the time zone it was given), so server and browser agree.
  const pageHref = (n: number) => auditHref({ ...filter, q: filter.q }, n);

  const exp = () => {
    if (!total) return toast("There is nothing to export. Clear the filters first.");
    const n = Math.min(total, 10_000);
    ask({ title: `Export ${num(n)} audit ${n === 1 ? "entry" : "entries"}?`, description: "The file holds names and network addresses. The export is recorded here.", verb: "Export CSV", needReason: true },
      (reason) => run(exportAudit({ reason, filter: { ...current, tz: new Date().getTimezoneOffset() } }), {
        onOk: (r) => {
          try {
            const u = URL.createObjectURL(new Blob([String(r.data?.csv ?? "")], { type: "text/csv" }));
            const a = document.createElement("a"); a.href = u; a.download = `audit-log-${today()}.csv`; a.click();
            setTimeout(() => URL.revokeObjectURL(u), 2000);
          } catch { toast("Your browser blocked the download. Allow downloads for this site and try again."); }
        },
      }));
  };

  const header = (
    <div className="ph"><div className="ph-l"><span className="eyebrow">Record</span><h1 className="display d-m">Audit log</h1><p className="lede">Who did what, when and from where. Entries can’t be changed or deleted.</p></div>
      <div className="ph-r"><button type="button" className="btn ghost" onClick={exp}>Export CSV</button></div></div>
  );
  if (!all) return (<>{header}<section className="panel empty"><h2 className="h2">Nothing recorded yet</h2><span className="small" style={{ maxWidth: 440 }}>Every change made in the console or by a business is written here as it happens.</span><Link className="btn lime" href="/console">Back to overview</Link></section></>);

  return (
    <>
      {header}
      <div className="row" style={{ flexWrap: "wrap" }}>
        <input className="input" type="search" style={{ width: 250, maxWidth: "100%" }} aria-label="Search the audit log" placeholder="Search who, what or why…" autoComplete="off" maxLength={200} value={q}
          onChange={(e) => { typed.current = true; setQ(e.target.value); }} />
        <select className="select" style={{ width: 160 }} aria-label="Who" value={kind} onChange={(e) => set({ kind: e.target.value as AuditFilter["kind"] })}>
          <option value="All">Everyone</option><option value="Staff">Platform</option><option value="Business">Businesses</option><option value="System">System</option></select>
        <select className="select" style={{ width: 200 }} aria-label="Business" value={org} onChange={(e) => set({ tenantId: e.target.value || null })}>
          <option value="">All businesses</option>{orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
        <select className="select" style={{ width: 160 }} aria-label="Period" value={period} onChange={(e) => { const p = e.target.value as AuditPeriod; set({ period: p, ...(p === "Custom" ? { from, to } : {}) }); }}>
          <option>All time</option><option>Today</option><option>Last 7 days</option><option>Custom</option></select>
        {period === "Custom" && <>
          <label className="row small">From <input className="input" type="date" style={{ width: 170 }} value={from} max={today()} onChange={(e) => { setFrom(e.target.value); if (!badRange({ period, from: e.target.value, to })) set({ from: e.target.value }); }} /></label>
          <label className="row small">To <input className="input" type="date" style={{ width: 170 }} value={to} max={today()} onChange={(e) => { setTo(e.target.value); if (!badRange({ period, from, to: e.target.value })) set({ to: e.target.value }); }} /></label>
        </>}
      </div>
      {bad && <p className="ferr" role="alert">The first date is after the last one. Swap them to see entries.</p>}
      {rows.length > 0 && !bad && (
        <div className="tbl-wrap" role="region" aria-label="Audit entries" tabIndex={0} aria-busy={loading} style={loading ? { opacity: 0.6 } : undefined}><table className="tbl"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Business</th><th>Change</th><th>From</th><th>Reason</th></tr></thead><tbody>
          {rows.map((r) => <tr key={r.id}><td className="num">{r.w}</td><td>{r.who}</td><td><Link href={`/console/audit/${r.id}`}>{r.action}</Link></td><td>{r.business}</td><td>{r.change}</td><td className="num muted" translate="no">{r.ip}</td><td className="muted">{r.reason}</td></tr>)}
        </tbody></table></div>
      )}
      {!rows.length && !bad && <div className="panel empty"><h2 className="h2">No entries match</h2><span className="small">Try broader words or a longer period.</span><button type="button" className="btn ghost sm" onClick={clear}>Clear all filters</button></div>}
      {!bad && total > 0 && (
        <nav className="row between" style={{ flexWrap: "wrap" }} aria-label="Audit log pages">
          <p className="small muted" role="status">{loading ? "Loading…" : `Page ${num(page)} of ${num(pages)} · ${num(total)} ${total === 1 ? "entry" : "entries"}${total < all ? ` of ${num(all)}` : ""}`}</p>
          <div className="row">
            {page > 1 ? <Link className="btn ghost sm" href={pageHref(page - 1)} scroll={false} rel="prev">Previous</Link> : <button type="button" className="btn ghost sm" disabled aria-disabled="true">Previous</button>}
            {page < pages ? <Link className="btn ghost sm" href={pageHref(page + 1)} scroll={false} rel="next">Next</Link> : <button type="button" className="btn ghost sm" disabled aria-disabled="true">Next</button>}
          </div>
        </nav>
      )}
      {dialog}
    </>
  );
}
