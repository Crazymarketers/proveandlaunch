"use client";
/**
 * Owner activity page view (client): the business's own activity feed with search. Data comes from the server page.
 */

import Link from "next/link";
import { useState } from "react";

type Row = { id: string; t: number; when: string; who: string; action: string; detail: string };
const PERIODS = ["All time", "Today", "Last 7 days"] as const;
type P = (typeof PERIODS)[number];
const since = (p: P) => { if (p === "All time") return 0; const d = new Date(); d.setHours(0, 0, 0, 0); return p === "Today" ? d.getTime() : d.getTime() - 6 * 86_400_000; };

/** Renders the activity feed rows. */
export function ActivityView({ rows }: { rows: Row[] }) {
  const [q, setQ] = useState("");
  const [w, setW] = useState("Everyone");
  const [p, setP] = useState<P>("All time");
  const people = [...new Set(rows.map((r) => r.who))];
  const lo = since(p);
  const list = rows.filter((r) => r.t >= lo && (w === "Everyone" || r.who === w) && `${r.when} ${r.who} ${r.action} ${r.detail}`.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Record</span><h1 className="display d-m">Activity</h1><p className="lede">Who did what in your business.</p></div></div>
      {rows.length > 0 && (
        <div className="row">
          <input className="input" style={{ width: 260, maxWidth: "100%" }} aria-label="Search activity" placeholder="Search activity…" autoComplete="off" value={q} onChange={(e) => setQ(e.target.value)} />
          <select className="select" style={{ width: 200, maxWidth: "100%" }} aria-label="Person" value={w} onChange={(e) => setW(e.target.value)}><option>Everyone</option>{people.map((o) => <option key={o}>{o}</option>)}</select>
          <select className="select" style={{ width: 160, maxWidth: "100%" }} aria-label="Period" value={p} onChange={(e) => setP(e.target.value as P)}>{PERIODS.map((o) => <option key={o}>{o}</option>)}</select>
        </div>
      )}
      <section className="panel">
        <div className="list">
          {list.map((a) => <div key={a.id} className="li"><span className="num muted" style={{ width: 110 }}>{a.when}</span><span className="grow"><b>{a.action}</b><small>{a.detail}</small></span><span>{a.who}</span></div>)}
          {!list.length && (rows.length
            ? <div className="empty"><h2 className="h2">Nothing matches</h2><span className="small">Try broader words or a longer period.</span><button type="button" className="btn ghost sm" onClick={() => { setQ(""); setW("Everyone"); setP("All time"); }}>Clear all filters</button></div>
            : <div className="empty"><h2 className="h2">Nothing yet</h2><span className="small">Invites, sign-ins and changes your team makes appear here.</span><Link className="btn ghost sm" href="/app/team">Open team</Link></div>)}
        </div>
      </section>
    </>
  );
}
