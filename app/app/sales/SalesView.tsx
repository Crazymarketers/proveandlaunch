"use client";
/**
 * Owner sales page view: who is moving the pipeline, what buyers say (outcome tags) and every deal.
 */

import Link from "next/link";
import { useState } from "react";

type Deal = { id: string; name: string; company: string; owner: string; ownerId: string; stage: string; closes: string; value: string };

/** Renders the team table, outcome tags and deals. */
export function SalesView({ team, tags, deals, stages }: { team: { id: string; name: string; accounts: number; open: number; value: string; won: number }[]; tags: { label: string; count: number }[]; deals: Deal[]; stages: string[] }) {
  const [p, setP] = useState("All");
  const [g, setG] = useState("All");
  const rows = deals.filter((d) => (p === "All" || d.ownerId === p) && (g === "All" || d.stage === g));
  const max = Math.max(1, ...tags.map((t) => t.count));
  return (
    <>
      <div className="row">
        <select className="select" style={{ width: 220 }} aria-label="Person" value={p} onChange={(e) => setP(e.target.value)}><option value="All">Everyone</option>{team.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
        <select className="select" style={{ width: 180 }} aria-label="Stage" value={g} onChange={(e) => setG(e.target.value)}><option value="All">All stages</option>{stages.map((s) => <option key={s}>{s}</option>)}</select>
      </div>
      <div className="tbl-wrap" role="region" aria-label="Sales by person" tabIndex={0}><table className="tbl"><thead><tr><th>Person</th><th className="r">Accounts</th><th className="r">Open deals</th><th className="r">Open value</th><th className="r">Won</th></tr></thead>
        <tbody>{team.map((r) => <tr key={r.id}><td className="nm">{r.name}</td><td className="r num">{r.accounts}</td><td className="r num">{r.open}</td><td className="r num">{r.value}</td><td className="r num">{r.won}</td></tr>)}</tbody></table></div>
      <section className="panel"><div className="panel-h"><h2 className="h2">What buyers say</h2><span className="small muted">From calls, emails and meetings</span></div>
        <div className="pad stack">{tags.map((o) => <div className="hbar" key={o.label}><span>{o.label}</span><div className="bar"><span style={{ width: `${Math.round((o.count / max) * 100)}%` }} /></div><span className="num">{o.count}</span></div>)}</div></section>
      <h2 className="h2">Deals</h2>
      {rows.length ? (
        <div className="tbl-wrap" role="region" aria-label="Deals" tabIndex={0}><table className="tbl"><thead><tr><th>Deal</th><th>Account</th><th>Owner</th><th>Stage</th><th>Closes</th><th className="r">Value</th></tr></thead>
          <tbody>{rows.map((r) => <tr key={r.id}><td className="nm"><Link href={`/sales/leads/${r.id}`}>{r.name}</Link></td><td>{r.company}</td><td>{r.owner}</td><td><span className="tag">{r.stage}</span></td><td className="num">{r.closes}</td><td className="r num">{r.value}</td></tr>)}</tbody></table></div>
      ) : (
        <div className="panel empty"><h3 className="h2">No deals match</h3><span className="small">Choose another person or stage.</span><button type="button" className="btn ghost sm" onClick={() => { setP("All"); setG("All"); }}>Clear all filters</button></div>
      )}
    </>
  );
}
