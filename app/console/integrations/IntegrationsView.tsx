"use client";
import Link from "next/link";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { money } from "@/shared/format";
import { resendDeliveries } from "../actions";
import { partnerCls } from "../products/ProductsView";

export type IntegrationsProps = {
  partners: { key: string; name: string; usedFor: string; status: string; balance: string; sync: string; errors: number; cost: number; mask: string }[];
  hooks: { id: string; title: string; line: string; delivered: boolean }[];
  /** The simulation engines (research module), or null when this person can't see research. Engine names are console-only. */
  engines?: EngineLine[] | null;
};
export type EngineLine = { key: string; name: string; enabled: boolean; health: "ok" | "down" | "not_connected"; detail: string; version: string; models: string[]; runs30d: number; failed30d: number };
const engineState = (e: EngineLine): [string, string] => (!e.enabled ? ["Turned off", "st off"] : e.health === "ok" ? ["Healthy", "st ok"] : e.health === "down" ? ["Down", "st bad"] : ["Not connected", "st warn"]);
type F = "All" | "Needs attention" | "Healthy";
export const partnerHref = (key: string) => `/console/integrations/${encodeURIComponent(key)}`;

export function IntegrationsView({ partners, hooks, engines }: IntegrationsProps) {
  const { fire } = useRun();
  const [f, setF] = useState<F>("All");
  const [q, setQ] = useState("");
  const ok = (s: string) => s === "Healthy";
  const rows = partners.filter((p) => (f === "All" || (f === "Healthy" ? ok(p.status) : !ok(p.status))) && `${p.name} ${p.usedFor}`.toLowerCase().includes(q.trim().toLowerCase()));
  const header = (
    <div className="ph"><div className="ph-l"><span className="eyebrow">Connections</span><h1 className="display d-m">Integrations</h1>
      <p className="lede">Health, balance and last sync for every provider. Keys stay masked and never reach a business.</p></div>
      <div className="ph-r"><Link className="btn ghost" href="/console/integrations/keys">Manage keys</Link></div></div>
  );
  if (!partners.length) return (<>{header}<section className="panel empty"><h2 className="h2">No integrations yet</h2>
    <span className="small" style={{ maxWidth: 440 }}>Connect a data, voice or payment provider so businesses can find and reach people.</span><Link className="btn lime" href="/console/products">View partners</Link></section></>);
  return (
    <>
      {header}
      <div className="row">
        <input className="input" style={{ width: 260, maxWidth: "100%" }} type="search" aria-label="Search providers" placeholder="Search providers…" autoComplete="off" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="seg" role="group" aria-label="Status">
          {(["All", "Needs attention", "Healthy"] as F[]).map((x) => <button key={x} type="button" className={f === x ? "on" : ""} aria-pressed={f === x} onClick={() => setF(x)}>
            {x} {x === "All" ? partners.length : partners.filter((p) => (x === "Healthy" ? ok(p.status) : !ok(p.status))).length}</button>)}
        </div>
      </div>
      {rows.length ? (
        <div className="tbl-wrap" role="region" aria-label="Providers" tabIndex={0}><table className="tbl"><thead><tr><th>Provider</th><th>Status</th><th>Balance</th><th>Last sync</th><th className="r">Errors, 24 h</th><th className="r">Cost this month</th><th>Key</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
          {rows.map((p) => (
            <tr key={p.key}><td><Link href={partnerHref(p.key)}>{p.name}</Link><small>{p.usedFor}</small></td><td><span className={partnerCls(p.status)}>{p.status}</span></td>
              <td className="num">{p.balance}</td><td>{p.sync}</td><td className="r num">{p.errors}</td><td className="r num">{p.cost ? money(p.cost) : "—"}</td><td className="num muted" translate="no">{p.mask}</td>
              <td className="acts"><Link className="btn ghost sm" href={partnerHref(p.key)} aria-label={`Open ${p.name}`}>Open</Link></td></tr>))}
        </tbody></table></div>
      ) : (
        <div className="panel empty"><h2 className="h2">No provider matches</h2><span className="small">Try a shorter name or another status.</span>
          <button type="button" className="btn ghost sm" onClick={() => { setQ(""); setF("All"); }}>Clear all filters</button></div>
      )}
      {engines && (
        <section className="panel" aria-labelledby="eng-h"><div className="panel-h"><h2 className="h2" id="eng-h">Simulation engines</h2><Link className="btn ghost sm" href="/console/research">Manage engines</Link></div>
          {engines.length ? (
            <div className="tbl-wrap" style={{ border: 0 }} role="region" aria-label="Simulation engines" tabIndex={0}><table className="tbl"><thead><tr><th>Engine</th><th>Status</th><th>Version</th><th className="r">Runs, 30 days</th><th className="r">Failed</th></tr></thead><tbody>
              {engines.map((e) => { const [label, cls] = engineState(e); return (
                <tr key={e.key}><td>{e.name}<small>{e.models.length ? e.models.join(", ") : "No model uses it yet"}</small></td>
                  <td><span className={cls}>{label}</span><small>{e.enabled ? e.detail : "No new runs until it’s turned back on"}</small></td>
                  <td className="num muted" translate="no">{e.version}</td><td className="r num">{e.runs30d}</td><td className="r num">{e.failed30d}</td></tr>); })}
            </tbody></table></div>
          ) : <div className="empty"><h3 className="h2">No engines yet</h3><span className="small">Engines show here once the research module lists them.</span></div>}
        </section>
      )}
      <section className="panel"><div className="panel-h"><h2 className="h2">Failed deliveries</h2></div><div className="list">
        {hooks.map((h) => (
          <div className="li" key={h.id}><span className="grow"><b>{h.title}</b><small>{h.line}</small></span><span className={"st " + (h.delivered ? "ok" : "bad")}>{h.delivered ? "Delivered" : "Failed"}</span>
            {!h.delivered && <button type="button" className="btn ghost sm" onClick={() => fire(resendDeliveries({ id: h.id }))} aria-label={`Send ${h.title} again`}>Send again</button>}</div>))}
        {!hooks.length && <div className="li"><span className="grow small muted">Nothing has failed. Deliveries that fail show here so you can send them again.</span></div>}
      </div></section>
      <p className="small muted">Calls, errors and balances are real, from the last 24 hours. A provider that isn’t switched on shows no calls. Engine status is checked live when this page opens.</p>
    </>
  );
}
