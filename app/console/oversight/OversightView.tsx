"use client";
/**
 * Console customer-data oversight view: live, ready and past support sessions.
 */

import Link from "next/link";
import { useEffect, useState } from "react";
import { useRun } from "@/components/console/useRun";
import { updateAccess } from "../actions";

type Table = { heads: string[]; rows: string[][] };
/** What the oversight page passes in. */
export type OversightProps = {
  live: { id: string; business: string; reason: string; endsAt: string; tabs: Record<"leads" | "jobs" | "use" | "qual", Table> } | null;
  ready: { id: string; business: string; line: string }[];
  past: { id: string; business: string; line: string; status: string }[];
};
const TABS = [["leads", "Leads"], ["jobs", "Jobs"], ["use", "Usage"], ["qual", "Data quality"]] as const;
const EMPTY: Record<string, string> = { leads: "This business has no leads yet.", jobs: "No failed or retried jobs.", use: "No credits used in the last 30 days.", qual: "Data quality checks start once there are leads." };
const LEVELS = [["Totals and health", "Balances, usage, failed jobs", "Always", "tag ok"], ["Business activity", "Leads, jobs and data quality, names hidden", "With consent", "tag lime"],
  ["Recordings and contact details", "Needs a separate compliance request", "Compliance only", "tag"], ["Passwords and card numbers", "Not stored where staff can reach them", "Never", "tag ink"]];

/** Renders the oversight tables. */
export function OversightView({ live, ready, past }: OversightProps) {
  const { fire } = useRun();
  const [tab, setTab] = useState<(typeof TABS)[number][0]>("leads");
  const [left, setLeft] = useState<number | null>(null);
  useEffect(() => {
    if (!live) return;
    const tick = () => setLeft(Math.max(0, Math.ceil((new Date(live.endsAt).getTime() - Date.now()) / 60000)));
    tick();
    const t = setInterval(tick, 30000);
    return () => clearInterval(t);
  }, [live]);
  const t = live?.tabs[tab];
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Privacy</span><h1 className="display d-m">Customer data oversight</h1>
        <p className="lede">Business data is closed. You can look inside one business at a time, read-only, for 60 minutes, after its owner agrees.</p></div>
        <div className="ph-r"><Link className="btn" href="/console/oversight/access">Ask for access</Link></div></div>

      {live && t && (<>
        <section className="hero" style={{ gridTemplateColumns: "minmax(0, 1fr) auto" }}>
          <div className="stack s4"><span className="eyebrow">Session open · read-only</span><b className="h1">{live.business}</b>
            <span className="sub">{live.reason} · ends in {left ?? 60} minutes · names are hidden</span></div>
          <button type="button" className="btn lime" onClick={() => fire(updateAccess({ id: live.id, to: "ended" }))}>End session</button>
        </section>
        <div className="tabs" role="tablist" aria-label="Business data">
          {TABS.map(([k, l]) => <button key={k} type="button" role="tab" aria-selected={tab === k} className={"tab" + (tab === k ? " on" : "")} onClick={() => setTab(k)}>{l}</button>)}
        </div>
        {t.rows.length ? (
          <div className="tbl-wrap" role="region" aria-label={`${live.business} data`} tabIndex={0}><table className="tbl"><thead><tr>{t.heads.map((h) => <th key={h}>{h}</th>)}</tr></thead><tbody>
            {t.rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}
          </tbody></table></div>
        ) : <div className="panel empty"><b className="h2">Nothing here</b><span className="small">{EMPTY[tab]}</span></div>}
      </>)}

      {ready.length > 0 && (
        <section className="panel"><div className="panel-h"><h2 className="h2">Ready to open</h2></div><div className="list">
          {ready.map((r) => <div className="li" key={r.id}><span className="grow"><b className="small">{r.business}</b><small>{r.line}</small></span>
            <button type="button" className="btn lime sm" disabled={!!live} onClick={() => fire(updateAccess({ id: r.id, to: "open" }))}>Open session</button></div>)}
        </div></section>
      )}
      {!live && !ready.length && (
        <section className="panel empty"><b className="h2">Every business is closed</b><span className="small" style={{ maxWidth: 460 }}>To look inside one, ask its owner and say why. They can refuse.</span>
          <Link className="btn ghost sm" href="/console/oversight/access">Ask for access</Link></section>
      )}

      <div className="split even">
        <section className="panel"><div className="panel-h"><h2 className="h2">What staff can see</h2></div><div className="list">
          {LEVELS.map(([a, b, v, c]) => <div className="li" key={a}><span className="grow"><b className="small">{a}</b><small>{b}</small></span><span className={c}>{v}</span></div>)}
        </div></section>
        <section className="panel"><div className="panel-h"><h2 className="h2">Past sessions</h2><Link className="small" href="/console/audit">Audit log</Link></div><div className="list">
          {past.map((p) => <div className="li" key={p.id}><span className="grow"><b className="small">{p.business}</b><small>{p.line}</small></span><span className="tag">{p.status}</span></div>)}
          {!past.length && <div className="li"><span className="grow small muted">No sessions yet.</span></div>}
        </div></section>
      </div>
    </>
  );
}
