/**
 * Page `/console`. Permission checked on the server: `platform.console`.
 */

import Link from "next/link";
import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { alerts, auditRows, businesses, currentIncident, monthlyRevenue, partners, priceBook, totals } from "@/platform/admin/console";
import { cents, money, monthLong, num, when } from "@/shared/format";

export const metadata: Metadata = { title: "Overview" };

/** Design: flow-sa-02-platform */
export default async function Overview() {
  const actor = await requireActor("platform.console");
  const d = await withPlatform({ userId: actor.userId }, async (q) => {
    const list = await businesses(q);
    const pb = await priceBook(q), al = await alerts(q), inc = await currentIncident(q);
    const pts = await partners(q, list), months = await monthlyRevenue(q), acts = await auditRows(q, 5);
    return { list, pb, al, inc, pts, months, acts };
  });
  const t = totals(d.list, d.pb.unit);
  const byId = new Map(d.list.map((b) => [b.id, b]));
  const todo: { k: string; t: string; s: string; h: string; cta: string; cls: string }[] = [];
  for (const a of d.al.filter((x) => x.status === "Open" && x.severity === "High"))
    todo.push({ k: "Security", t: a.summary, s: `${byId.get(a.tenantId ?? "")?.name ?? "All businesses"} · ${when(a.at)}`, h: `/console/security/${a.id}`, cta: "Review alert", cls: "st bad" });
  if (d.inc && d.inc.status !== "resolved")
    todo.push({ k: "Incident", t: d.inc.title, s: `${d.inc.status[0].toUpperCase() + d.inc.status.slice(1)} · Apollo`, h: `/console/health/${d.inc.id}`, cta: "Open incident", cls: "st bad" });
  for (const p of d.pts.filter((p) => p.status === "Errors"))
    todo.push({ k: "Partner", t: p.keyCheck && !p.keyCheck.ok ? `${p.name} refused its key` : `${p.name} is failing`,
      s: p.keyCheck && !p.keyCheck.ok ? p.keyCheck.note : `${p.health.errors24h} failed call${p.health.errors24h === 1 ? "" : "s"} in 24 hours`,
      h: `/console/integrations/${encodeURIComponent(p.key)}`, cta: "Open provider", cls: "st bad" });
  for (const p of d.pts.filter((p) => p.health.balance.amount != null && p.health.balance.lowBelow != null && p.health.balance.amount < p.health.balance.lowBelow))
    todo.push({ k: "Balance", t: `${p.name} has ${p.health.balance.label} left`, s: "Top it up with the provider", h: `/console/integrations/${encodeURIComponent(p.key)}`, cta: "Open provider", cls: "st warn" });
  for (const b of d.list.filter((b) => b.status === "Low balance"))
    todo.push({ k: "Balance", t: `${b.name} has ${num(b.balance)} credits left`, s: `About ${Math.max(1, Math.round(b.balance / Math.max(1, b.used / 30)))} days`, h: `/console/businesses/${b.id}`, cta: "Open business", cls: "st warn" });
  for (const b of d.list.filter((b) => b.users > b.seats))
    todo.push({ k: "Seats", t: `${b.name} uses ${b.users} of ${b.seats} seats`, s: "Add seats or change plan", h: `/console/businesses/${b.id}`, cta: "Open business", cls: "st warn" });

  const active = d.list.filter((b) => b.status === "Active").length;
  const prev = d.months[d.months.length - 2]?.revenue ?? 0;
  const growth = prev ? Math.round(((t.revenue - prev) / prev) * 100) : 0;
  const maxRev = Math.max(1, ...d.months.map((m) => m.revenue));
  const openAlerts = d.al.filter((a) => a.status === "Open" || a.status === "Investigating").length;
  const kp = [
    ["Businesses", String(d.list.length), `${active} active`], ["People", num(t.users), "across all businesses"], ["Credits used", num(t.used), "this month"],
    ["Revenue", money(t.revenue), `${growth >= 0 ? "+" : ""}${growth}% on ${monthLong(new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1))}`], ["Open alerts", String(openAlerts), "security"],
  ];
  const pnl = [["Plan fees", money(t.fees)], [`Credits used at ${cents(d.pb.unit)}`, money(t.used * d.pb.unit)], ["Partner cost", "−" + money(t.cost)], ["Margin", `${t.margin}%`]];
  const now = new Date();

  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">{monthLong(now)} {now.getFullYear()}</span><h1 className="display d-m">Overview</h1>
        <p className="lede">{todo.length ? `${todo.length}${todo.length === 1 ? " thing needs" : " things need"} you today.` : "Everything is running."}</p></div>
        <div className="ph-r"><Link className="btn ghost" href="/console/revenue">View revenue</Link></div></div>
      <div className="kpis k5">{kp.map(([l, v, dd]) => <div className="kpi" key={l}><span className="eyebrow">{l}</span><b>{v}</b><span className="delta">{dd}</span></div>)}</div>
      <div className="split">
        <section className="panel"><div className="panel-h"><h2 className="h2">Needs you</h2></div><div className="list">
          {todo.map((x, i) => <div className="li" key={i}><span className={x.cls} style={{ width: "104px" }}>{x.k}</span><span className="grow"><b>{x.t}</b><small>{x.s}</small></span><Link className="btn ghost sm" href={x.h} aria-label={`${x.cta}: ${x.t}`}>{x.cta}</Link></div>)}
          {!todo.length && <div className="empty"><h3 className="h2">Nothing needs you</h3><span className="small">Security alerts, low balances and incidents appear here.</span><Link className="btn ghost sm" href="/console/audit">View audit log</Link></div>}
        </div></section>
        <section className="panel"><div className="panel-h"><h2 className="h2">What you keep</h2></div><div className="pad"><b className="display d-l" style={{ display: "block", marginBottom: "16px" }}>{money(t.kept)}</b>
          {pnl.map(([l, v]) => <div className="kv" key={l}><span>{l}</span><b className="num">{v}</b></div>)}</div></section>
      </div>
      <div className="split">
        <section className="panel"><div className="panel-h"><h2 className="h2">Revenue and partner cost</h2><span className="row"><span className="lg"><i></i>Revenue</span><span className="lg"><i className="c"></i>Partner cost</span></span></div>
          <div className="pad"><div className="cols" role="img" aria-label={`Revenue and partner cost for the last six months. This month: revenue ${money(t.revenue)}, partner cost ${money(t.cost)}.`}>
            {d.months.map((m) => <div key={m.label}><div className="pr"><i style={{ height: `${Math.round((m.revenue / maxRev) * 100)}%` }} title={money(m.revenue)}></i><i className="c" style={{ height: `${Math.round((m.cost / maxRev) * 100)}%` }} title={money(m.cost)}></i></div><small>{m.label}</small></div>)}
          </div></div></section>
        <section className="panel"><div className="panel-h"><h2 className="h2">Latest activity</h2></div><div className="list">
          {d.acts.map((a) => <Link className="li btnli" href={`/console/audit/${a.id}`} style={{ textDecoration: "none" }} key={a.id}><span className="grow"><b>{a.action}</b><small>{a.business} · {a.who}</small></span><span className="tiny muted">{when(a.at)}</span></Link>)}
          {!d.acts.length && <div className="empty"><h3 className="h2">No activity yet</h3><span className="small">Changes made here and by businesses show up as they happen.</span></div>}
        </div></section>
      </div>
    </>
  );
}
