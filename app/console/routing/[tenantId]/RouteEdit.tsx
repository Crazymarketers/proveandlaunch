"use client";
/**
 * Console route editor (client): choose a provider per capability for one business, with the estimated cost and
 * margin.
 */

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import type { Capability, RouteChoices } from "@/modules/integrations/routing";
import { changeRouting } from "../../actions";

/** What the route editor page passes in. */
export type RouteEditProps = {
  id: string; name: string; current: RouteChoices; options: { id: string; name: string }[];
  slots: { key: Capability; label: string; seenAs: string; options: { name: string; note: string }[] }[];
  /** Price tables come from the server as data, so provider names never ship in a shared JS bundle. */
  prices: { cost: Record<string, number>; match: Record<string, number>; leadPrice: number };
};

/** Renders the route editor. */
export function RouteEdit({ id, name, current, options, slots, prices }: RouteEditProps) {
  const matchRate = (r: RouteChoices) => prices.match[r.con] ?? 0.8;
  const costPerLead = (r: RouteChoices) => (prices.cost[r.sig] + prices.cost[r.con] + prices.cost[r.ver] + prices.cost[r.ai]) / matchRate(r);
  const marginPerLead = (r: RouteChoices) => Math.round(((prices.leadPrice - costPerLead(r)) / prices.leadPrice) * 100);
  const router = useRouter();
  const { run } = useRun();
  const [draft, setDraft] = useState<Partial<RouteChoices>>({});
  const [why, setWhy] = useState("");
  const [re, setRe] = useState("");
  const next: RouteChoices = { ...current, ...draft };
  const changed = slots.filter((s) => next[s.key] !== current[s.key]);
  const pct = (n: number) => `${Math.round(n * 100)}%`, c = (r: RouteChoices) => `${(costPerLead(r) * 100).toFixed(1)}¢`;
  const impact: [string, string, string][] = [["Cost per lead", c(current), c(next)], ["People found", pct(matchRate(current)), pct(matchRate(next))], ["Margin per lead", `${marginPerLead(current)}%`, `${marginPerLead(next)}%`]];
  const reset = () => { setDraft({}); setWhy(""); setRe(""); };
  const save = async () => {
    if (!changed.length) return setRe("Choose a different source first.");
    if (!why.trim()) return setRe("Add a reason for the audit log.");
    const patch = Object.fromEntries(changed.map((s) => [s.key, next[s.key]]));
    const err = await run(changeRouting({ tenantId: id, patch, reason: why.trim() }), {
      onOk: reset,
      undo: (r) => changeRouting({ tenantId: id, patch: (r.data?.previous ?? {}) as Record<string, string>, reason: "Undo within 8 seconds" }),
    });
    if (err) setRe(err);
  };

  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb"><Link href="/console/routing">Provider routing</Link></nav>
      <div className="ph"><div className="ph-l"><span className="eyebrow">One business</span><h1 className="display d-m">{name}</h1><p className="lede">Pick a source for each kind of data. The impact updates as you choose.</p></div>
        <div className="ph-r"><select className="select" style={{ width: 220 }} aria-label="Business" value={id} onChange={(e) => router.push(`/console/routing/${e.target.value}`)}>
          {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></div></div>
      <div className="split">
        <section className="panel">
          {slots.map((s) => (
            <div className="pad stack s8" style={{ borderBottom: "1px solid #E4E2DB" }} key={s.key}>
              <div className="row between"><h2 className="h3" id={`slot-${s.key}`}>{s.label}</h2><span className="tiny muted">Businesses see “{s.seenAs}”</span></div>
              <div className="opts" role="group" aria-labelledby={`slot-${s.key}`}>
                {s.options.map((o) => (
                  <button key={o.name} type="button" className={"opt" + (next[s.key] === o.name ? " on" : "")} aria-pressed={next[s.key] === o.name}
                    onClick={() => { setDraft({ ...draft, [s.key]: o.name }); setRe(""); }}>
                    <b className="small">{o.name}</b><span className="tiny muted">{o.note}{current[s.key] === o.name ? " · now" : ""}</span></button>))}
              </div>
            </div>))}
        </section>
        <div className="stack">
          <section className="panel"><div className="panel-h"><h2 className="h2">What changes</h2></div><div className="pad" aria-live="polite">
            {impact.map(([l, a, b]) => <div className="kv" key={l}><span>{l}</span><b className="num">{a} → {b}</b></div>)}
            {changed.map((s) => <div className="kv" key={s.key}><span>{s.label}</span><b>{current[s.key]} → {next[s.key]}</b></div>)}
            {!changed.length && <p className="small muted" style={{ paddingTop: 10 }}>Nothing changed yet.</p>}
          </div></section>
          <section className="panel pad stack">
            <div className="field"><label htmlFor="rw">Reason (saved in the audit log)</label>
              <input id="rw" className="input" autoComplete="off" maxLength={500} value={why} aria-invalid={!!re} aria-describedby={re ? "rwe" : undefined} onChange={(e) => { setWhy(e.target.value); setRe(""); }} />
              {re && <p className="ferr" id="rwe" role="alert">{re}</p>}</div>
            <div className="row"><button type="button" className="btn lime" onClick={save}>Save routing</button><button type="button" className="btn ghost" onClick={reset}>Reset choices</button></div>
            <span className="small muted">Goes live straight away.</span>
          </section>
        </div>
      </div>
    </>
  );
}
