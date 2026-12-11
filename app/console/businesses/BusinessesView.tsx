"use client";
/**
 * Console businesses list view (client): every business with plan, seats, balance, revenue, data held and status.
 * "Data held" (added 2026-12-11) lets the super admin see how much each business stores, rows and files together, so
 * storage growth and its cost are never a surprise.
 */

import Link from "next/link";
import { useState } from "react";
import type { BizStatus } from "@/modules/admin/console";
import { money, num } from "@/shared/format";

/** One business row. `dataBytes` is the business's database rows plus stored files; `dataHeld` is it in plain units. */
export type BizRow = { id: string; name: string; city: string; owner: string; plan: string; users: number; seats: number; balance: number; revenue: number; margin: number; status: BizStatus; dataBytes: number; dataHeld: string };
type Filter = "All" | BizStatus;
type Sort = "rev" | "bal" | "users" | "data" | "n";
const FILTERS: Filter[] = ["All", "Active", "Low balance", "Invited", "Suspended", "Deleting"];
/** The status dot class for a business status. */
export const statusCls = (s: BizStatus) => "st " + (s === "Active" ? "ok" : s === "Suspended" ? "off" : s === "Deleting" ? "bad" : "warn");

/** Renders the businesses table with search. */
export function BusinessesView({ rows }: { rows: BizRow[] }) {
  const [cq, setCq] = useState("");
  const [fil, setFil] = useState<Filter>("All");
  const [so, setSo] = useState<Sort>("rev");
  const q = cq.trim().toLowerCase();
  const list = rows
    .filter((r) => (fil === "All" || r.status === fil) && (!q || `${r.name} ${r.owner}`.toLowerCase().includes(q)))
    .sort((a, b) => (so === "n" ? a.name.localeCompare(b.name) : so === "bal" ? a.balance - b.balance : so === "users" ? b.users - a.users : so === "data" ? b.dataBytes - a.dataBytes : b.revenue - a.revenue));
  const header = (
    <div className="ph"><div className="ph-l"><span className="eyebrow">Accounts</span><h1 className="display d-m">Businesses</h1><p className="lede">Every business, what it pays and whether it needs help.</p></div>
      <div className="ph-r"><Link className="btn lime" href="/console/businesses/new">Create a business</Link></div></div>
  );
  if (!rows.length) {
    return (<>{header}<section className="panel empty"><h2 className="h2">No businesses yet</h2><span className="small" style={{ maxWidth: 440 }}>Create the first one to set its plan and invite its owner.</span><Link className="btn lime" href="/console/businesses/new">Create a business</Link></section></>);
  }
  return (
    <>
      {header}
      <div className="row between">
        <div className="row">
          <input className="input" style={{ width: 260, maxWidth: "100%" }} type="search" autoComplete="off" placeholder="Search business or owner" aria-label="Search business or owner" value={cq} onChange={(e) => setCq(e.target.value)} />
          <div className="seg" role="group" aria-label="Status">
            {FILTERS.map((f) => <button key={f} type="button" className={fil === f ? "on" : ""} aria-pressed={fil === f} onClick={() => setFil(f)}>{f} {f === "All" ? rows.length : rows.filter((r) => r.status === f).length}</button>)}
          </div>
        </div>
        <label className="row small">Sort by <select className="select" style={{ width: 170 }} value={so} onChange={(e) => setSo(e.target.value as Sort)}>
          <option value="rev">Most revenue</option><option value="bal">Lowest balance</option><option value="users">Most people</option><option value="data">Most data held</option><option value="n">Name</option></select></label>
      </div>
      {list.length ? (
        <div className="tbl-wrap" role="region" aria-label="Businesses" tabIndex={0}><table className="tbl"><thead><tr><th>Business</th><th>Owner</th><th>Plan</th><th className="r">Seats</th><th className="r">Credits</th><th className="r">Revenue</th><th className="r">Margin</th><th className="r">Data held</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
          {list.map((r) => (
            <tr key={r.id}>
              <td><Link href={`/console/businesses/${r.id}`}>{r.name}</Link><small>{r.city}</small></td><td>{r.owner}</td><td>{r.plan}</td>
              <td className="r num">{r.users} / {r.seats}</td><td className="r num">{num(r.balance)}</td><td className="r num">{r.revenue ? money(r.revenue) : "—"}</td><td className="r num">{r.revenue ? `${r.margin}%` : "—"}</td><td className="r num">{r.dataHeld}</td>
              <td><span className={statusCls(r.status)}>{r.status}</span></td>
              <td className="acts"><Link className="btn ghost sm" href={`/console/businesses/${r.id}`} aria-label={`Open ${r.name}`}>Open</Link></td>
            </tr>))}
        </tbody></table></div>
      ) : (
        <div className="panel empty"><h2 className="h2">No business matches</h2><span className="small">Try a shorter name or another status.</span><button type="button" className="btn ghost sm" onClick={() => { setCq(""); setFil("All"); }}>Clear all filters</button></div>
      )}
    </>
  );
}
