"use client";
/**
 * Console revenue and margin view (client): revenue, provider cost and margin by period.
 */

import Link from "next/link";
import { useState } from "react";
import { cents, money, num } from "@/shared/format";

/** One period's revenue, cost and margin. */
export type Period = {
  label: string; unit: number; paying: number;
  totals: { revenue: number; cost: number; used: number; kept: number; margin: number; fees: number };
  rows: { id: string; name: string; plan: string; fee: number; used: number; revenue: number; cost: number; kept: number; margin: number }[];
  providers: { name: string; cost: number }[];
  pillars: { pillar: string; cost: number }[];
  usage: { op: string; label: string; units: number; unitName: string; credits: number; value: number }[];
  collected: { invoices: number; packs: number };
  problems: { id: string; name: string; state: string; detail: string; amount: number }[];
};
type SortKey = "kept" | "revenue" | "margin" | "name";

/** Renders revenue by period. */
export function RevenueView({ periods }: { periods: Period[] }) {
  const [pi, setPi] = useState(0);
  const [srt, setSrt] = useState<SortKey>("kept");
  const p = periods[pi], t = p.totals;
  const rows = [...p.rows].sort((a, b) => (srt === "name" ? a.name.localeCompare(b.name) : b[srt] - a[srt]));
  const mx = Math.max(1, ...p.providers.map((x) => x.cost));
  const kp = [
    ["Revenue", money(t.revenue), "plan fees and credits"], ["Partner cost", money(t.cost), `${t.revenue ? Math.round((t.cost / t.revenue) * 100) : 0}% of revenue`],
    ["Kept", money(t.kept), `${t.margin}% margin`], ["Credits used", num(t.used), `at ${cents(p.unit)} each`], ["Per paying business", money(p.paying ? t.revenue / p.paying : 0), "average revenue"],
  ];
  const pil = (n: string) => p.pillars.find((x) => x.pillar === n)?.cost ?? 0;
  const stm = [["Plan fees", money(t.fees)], ["Credits used", money(t.used * p.unit)], ["Revenue", money(t.revenue)], ["Sales data partners", "−" + money(pil("Sales data"))],
    ["Voice partners", "−" + money(pil("Voice"))], ["AI partners", "−" + money(pil("AI"))], ["Kept", money(t.kept)],
    ["Collected: plan invoices", money(p.collected.invoices)], ["Collected: credit packs", money(p.collected.packs)]];
  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb"><Link href="/console">Overview</Link></nav>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Overview</span><h1 className="display d-m">Revenue &amp; margin</h1><p className="lede">What each business pays, what partners charge, and what is left.</p></div>
        <div className="ph-r"><div className="seg" role="group" aria-label="Period">{periods.map((x, i) => <button key={x.label} type="button" className={i === pi ? "on" : ""} aria-pressed={i === pi} onClick={() => setPi(i)}>{x.label}</button>)}</div></div></div>
      <div className="kpis k5">{kp.map(([l, v, d]) => <div className="kpi" key={l}><span className="eyebrow">{l}</span><b>{v}</b><span className="delta">{d}</span></div>)}</div>
      <div className="row between"><h2 className="h2">By business</h2><div className="seg" role="group" aria-label="Sort">
        {([["kept", "Most kept"], ["revenue", "Most revenue"], ["margin", "Best margin"], ["name", "Name"]] as const).map(([k, l]) => <button key={k} type="button" className={srt === k ? "on" : ""} aria-pressed={srt === k} onClick={() => setSrt(k)}>{l}</button>)}</div></div>
      {rows.length ? (
        <div className="tbl-wrap" role="region" aria-label="Revenue by business" tabIndex={0}><table className="tbl"><thead><tr><th>Business</th><th>Plan</th><th className="r">Plan fee</th><th className="r">Credits used</th><th className="r">Revenue</th><th className="r">Partner cost</th><th className="r">Kept</th><th>Margin</th></tr></thead><tbody>
          {rows.map((r) => <tr key={r.id}><td><Link href={`/console/businesses/${r.id}`}>{r.name}</Link></td><td>{r.plan}</td><td className="r num">{r.revenue ? money(r.fee) : "—"}</td><td className="r num">{num(r.used)}</td><td className="r num">{r.revenue ? money(r.revenue) : "—"}</td><td className="r num">{r.revenue ? money(r.cost) : "—"}</td><td className="r num"><b>{r.revenue ? money(r.kept) : "—"}</b></td>
            <td style={{ minWidth: "150px" }}><div className="row" style={{ flexWrap: "nowrap" }}><div className="bar" style={{ flex: "1" }} aria-hidden="true"><span style={{ width: `${Math.max(0, r.margin)}%` }}></span></div><span className="num small">{r.revenue ? `${r.margin}%` : "—"}</span></div></td></tr>)}
        </tbody></table></div>
      ) : <section className="panel empty"><h2 className="h2">No revenue in this period</h2><span className="small">Businesses show here once they use credits.</span></section>}
      <div className="split even">
        <section className="panel"><div className="panel-h"><h2 className="h2">Where partner money goes</h2></div><div className="pad stack">
          {p.providers.map((x) => <div className="hbar" key={x.name}><span>{x.name}</span><div className="bar" aria-hidden="true"><span style={{ width: `${Math.round((x.cost / mx) * 100)}%` }}></span></div><span className="num small">{money(x.cost)}</span></div>)}
          {!p.providers.length && <span className="small muted">No partner cost in this period.</span>}</div></section>
        <section className="panel"><div className="panel-h"><h2 className="h2">Usage by type</h2><span className="tag">{p.label}</span></div>
          {p.usage.length ? (
            <div className="tbl-wrap" style={{ border: 0 }} role="region" aria-label="Usage by type" tabIndex={0}><table className="tbl"><thead><tr><th>What</th><th className="r">Used</th><th className="r">Credits</th><th className="r">Value</th></tr></thead><tbody>
              {p.usage.map((u) => <tr key={u.op}><td>{u.label}</td><td className="r num">{num(u.units)} {u.unitName}</td><td className="r num">{num(u.credits)}</td><td className="r num">{money(u.value)}</td></tr>)}
            </tbody></table></div>
          ) : <div className="pad"><span className="small muted">No usage in this period.</span></div>}
        </section>
        <section className="panel"><div className="panel-h"><h2 className="h2">Payment problems</h2><span className="tag">{p.problems.length}</span></div>
          {p.problems.length ? <div className="pad">{p.problems.map((x) => <div className="kv" key={x.id}><span><Link href={`/console/businesses/${x.id}`}>{x.name}</Link> · <span className={"st " + (x.state === "Read-only" ? "bad" : "warn")}>{x.state}</span> <span className="small muted">{x.detail}</span></span><b className="num">{money(x.amount)}</b></div>)}</div>
            : <div className="pad"><span className="small muted">Every business is paid up.</span></div>}
        </section>
        <section className="panel"><div className="panel-h"><h2 className="h2">Statement</h2><span className="tag">{p.label}</span></div><div className="pad">{stm.map(([l, v]) => <div className="kv" key={l}><span>{l}</span><b className="num">{v}</b></div>)}</div></section>
      </div>
    </>
  );
}
