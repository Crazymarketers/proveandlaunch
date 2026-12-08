"use client";
/**
 * Console provider routing view: the platform default route, each business's route (marking what it follows from the
 * platform default), savings found and routing rules.
 */

import Link from "next/link";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import { applyDefaultRouting, changeRouting, setRoutingRule } from "../actions";

/** What the routing page passes in. */
export type RoutingProps = {
  kpis: (readonly [string, string, string])[];
  rows: { id: string; name: string; sig: string; con: string; ver: string; voice: string; ai: string; own: string[]; cost: string; found: string; margin: number }[];
  suggestions: { tenantId: string; title: string; line: string; patch: Record<string, string> }[];
  rules: { failover: boolean; weekly: boolean };
  defaultLine: string;
  /** The platform default for each kind of data, and how many businesses follow it. */
  platform: { key: string; label: string; value: string; following: number }[];
  platformCost: string;
};

/** Renders provider routing. */
export function RoutingView({ kpis, rows, suggestions, rules, defaultLine, platform, platformCost }: RoutingProps) {
  const { run, fire } = useRun();
  const { ask, dialog } = useConfirm();
  const useDefault = () => ask({ title: "Use the platform default for every business?", description: `Removes each business’s own choices for data and AI, so all of them use ${defaultLine}. Each business keeps its own calling.`, verb: "Use the default", needReason: true },
    (reason) => run(applyDefaultRouting({ reason })));
  const apply = (s: RoutingProps["suggestions"][number]) => fire(changeRouting({ tenantId: s.tenantId, patch: s.patch, reason: "Suggested saving" }), {
    undo: (r) => changeRouting({ tenantId: s.tenantId, patch: (r.data?.previous ?? {}) as Record<string, string>, reason: "Undo within 8 seconds" }),
  });
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Routing</span><h1 className="display d-m">Provider routing</h1>
        <p className="lede">Where each business’s data comes from, and what one verified lead costs. Businesses never see these names.</p></div>
        <div className="ph-r"><button type="button" className="btn ghost" onClick={useDefault}>Use the default for everyone</button></div></div>
      <div className="kpis k4">{kpis.map(([l, v, d]) => <div className="kpi" key={l}><span className="eyebrow">{l}</span><b>{v}</b><span className="delta">{d}</span></div>)}</div>
      <section className="panel"><div className="panel-h"><h2 className="h2">Platform default</h2><span className="small muted">Every business uses this unless it has its own choice · {platformCost} a lead</span>
        <Link className="btn ghost sm" href="/console/routing/default">Change default</Link></div>
        <div className="list">{platform.map((p) => <div className="li" key={p.key}><span className="grow"><b className="small">{p.label}</b><small>{p.following} of {rows.length} {rows.length === 1 ? "business follows" : "businesses follow"} this</small></span><span className="small">{p.value}</span></div>)}</div>
      </section>
      {rows.length ? (
        <div className="tbl-wrap" role="region" aria-label="Routing by business" tabIndex={0}><table className="tbl"><thead><tr><th>Business</th><th>Signals</th><th>Contact data</th><th>Verification</th><th>Calls</th><th>AI</th><th className="r">Cost per lead</th><th className="r">Found</th><th>Margin</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
          {rows.map((r) => (
            <tr key={r.id}><td><Link href={`/console/businesses/${r.id}`}>{r.name}</Link></td>{(["sig", "con", "ver", "voice", "ai"] as const).map((k) => <td className="small" key={k}>{r[k]}{k !== "voice" && !r.own.includes(k) && <small className="muted">Platform default</small>}</td>)}
              <td className="r num">{r.cost}</td><td className="r num">{r.found}</td><td><span className={"st " + (r.margin >= 55 ? "ok" : "warn")}>{r.margin}%</span></td>
              <td className="acts"><Link className="btn ghost sm" href={`/console/routing/${r.id}`} aria-label={`Change routing for ${r.name}`}>Change</Link></td></tr>))}
        </tbody></table></div>
      ) : <section className="panel empty"><h2 className="h2">No businesses yet</h2><span className="small">Routing is set when a business is created.</span><Link className="btn lime" href="/console/businesses/new">Create a business</Link></section>}
      <div className="split even">
        <section className="panel"><div className="panel-h"><h2 className="h2">Savings we found</h2></div><div className="list">
          {suggestions.map((s) => <div className="li" key={s.title}><span className="grow"><b className="small">{s.title}</b><small>{s.line}</small></span><button type="button" className="btn lime sm" onClick={() => apply(s)}>Apply saving</button></div>)}
          {!suggestions.length && <div className="empty"><b className="h2">Nothing to save</b><span className="small">Every business is on its best-value route.</span></div>}
        </div></section>
        <section className="panel"><div className="panel-h"><h2 className="h2">Rules</h2></div><div className="list">
          {([["failover", "Switch automatically", "If a partner is slow or fails, use the backup"], ["weekly", "Check for savings every Monday", "Compares cost and people found for each business"]] as const).map(([k, l, d]) => (
            <div className="li" key={k}><span className="grow"><b className="small">{l}</b><small>{d}</small></span>
              <button type="button" className={"toggle" + (rules[k] ? " on" : "")} role="switch" aria-checked={rules[k]} aria-label={l} onClick={() => fire(setRoutingRule({ rule: k, on: !rules[k] }))}></button></div>))}
          <div className="li"><span className="grow"><b className="small">Hide partner names from businesses</b><small>Can’t be turned off</small></span><span className="tag ink">Always on</span></div>
        </div></section>
      </div>
      {dialog}
    </>
  );
}
