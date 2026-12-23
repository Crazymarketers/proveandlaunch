/**
 * Console route editor (client): choose a provider per capability, with the estimated cost and margin. One editor, two
 * levels (2026-12-08):
 *  - "platform": the platform default every business uses unless it has its own choice (calls and texts aren't set here);
 *  - "business": one business's own choices. Each kind of data can also be set to "Platform default", which removes the
 *    business's own choice so it follows the platform default again.
 * The drafting flow (pick, see the impact, give a reason, save, 8-second undo) is the same for both.
 */
"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import type { Capability, RouteChoices } from "@/platform/integrations/routing";
import { changeRouting, setDefaultRouting } from "../../actions";

/** What the route editor page passes in. `followDefault` is FOLLOW_DEFAULT from platform/integrations/routing, sent as data. */
export type RouteEditProps = {
  mode: "platform" | "business";
  /** The business id, or "default" for the platform default. */
  id: string; name: string;
  /** The route in use now (for a business: its own choices over the platform default). */
  current: RouteChoices;
  /** Business mode: the platform default, and which kinds of data the business has its own choice for. */
  platform?: RouteChoices; own?: Partial<RouteChoices>; followDefault?: string;
  options: { id: string; name: string }[];
  slots: { key: Capability; label: string; seenAs: string; options: { name: string; note: string }[] }[];
  /** Price tables come from the server as data, so provider names never ship in a shared JS bundle. */
  prices: { cost: Record<string, number>; match: Record<string, number>; leadPrice: number };
};

/** Renders the route editor. */
export function RouteEdit({ mode, id, name, current, platform, own = {}, followDefault = "Platform default", options, slots, prices }: RouteEditProps) {
  const matchRate = (r: RouteChoices) => prices.match[r.con] ?? 0.8;
  const costPerLead = (r: RouteChoices) => ((prices.cost[r.sig] ?? 0) + (prices.cost[r.con] ?? 0) + (prices.cost[r.ver] ?? 0) + (prices.cost[r.ai] ?? 0)) / matchRate(r);
  const marginPerLead = (r: RouteChoices) => Math.round(((prices.leadPrice - costPerLead(r)) / prices.leadPrice) * 100);
  const router = useRouter();
  const { run } = useRun();
  const [draft, setDraft] = useState<Partial<Record<Capability, string>>>({});
  const [why, setWhy] = useState("");
  const [re, setRe] = useState("");
  const isBiz = mode === "business";
  /** What each slot has selected: the business's own choice or "Platform default"; the platform's value in platform mode. */
  const follows = (k: Capability) => slots.find((s) => s.key === k)?.options.some((o) => o.name === followDefault) ?? false;
  const was = (k: Capability) => (isBiz ? own[k] ?? (follows(k) ? followDefault : current[k]) : current[k]);
  const picked = (k: Capability) => draft[k] ?? was(k);
  const resolve = (k: Capability, v: string) => (v === followDefault && platform ? platform[k] : v);
  const next = Object.fromEntries(slots.map((s) => [s.key, resolve(s.key, picked(s.key))])) as RouteChoices;
  const nextFull: RouteChoices = { ...current, ...next };
  const changed = slots.filter((s) => picked(s.key) !== was(s.key));
  const pct = (n: number) => `${Math.round(n * 100)}%`, c = (r: RouteChoices) => `${(costPerLead(r) * 100).toFixed(1)}¢`;
  const impact: [string, string, string][] = [["Cost per lead", c(current), c(nextFull)], ["People found", pct(matchRate(current)), pct(matchRate(nextFull))], ["Margin per lead", `${marginPerLead(current)}%`, `${marginPerLead(nextFull)}%`]];
  const label = (k: Capability, v: string) => (v === followDefault && platform ? `${followDefault} (${platform[k]})` : v);
  const reset = () => { setDraft({}); setWhy(""); setRe(""); };
  const save = async () => {
    if (!changed.length) return setRe("Choose a different source first.");
    if (!why.trim()) return setRe("Add a reason for the audit log.");
    const patch = Object.fromEntries(changed.map((s) => [s.key, picked(s.key)]));
    const err = await run(isBiz ? changeRouting({ tenantId: id, patch, reason: why.trim() }) : setDefaultRouting({ patch, reason: why.trim() }), {
      onOk: reset,
      undo: (r) => {
        const previous = (r.data?.previous ?? {}) as Record<string, string>;
        return isBiz ? changeRouting({ tenantId: id, patch: previous, reason: "Undo within 8 seconds" }) : setDefaultRouting({ patch: previous, reason: "Undo within 8 seconds" });
      },
    });
    if (err) setRe(err);
  };

  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb"><Link href="/console/routing">Provider routing</Link></nav>
      <div className="ph"><div className="ph-l"><span className="eyebrow">{isBiz ? "One business" : "Every business"}</span><h1 className="display d-m">{name}</h1>
        <p className="lede">{isBiz ? "Pick a source for each kind of data, or leave it on the platform default. The impact updates as you choose."
          : "The source every business uses unless it has its own choice. Calls and texts are set for each business."}</p></div>
        <div className="ph-r"><select className="select" style={{ width: 220 }} aria-label="Routing for" value={id} onChange={(e) => router.push(`/console/routing/${e.target.value}`)}>
          <option value="default">Platform default</option>
          {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></div></div>
      <div className="split">
        <section className="panel">
          {slots.map((s) => (
            <div className="pad stack s8" style={{ borderBottom: "1px solid #E4E2DB" }} key={s.key}>
              <div className="row between"><h2 className="h3" id={`slot-${s.key}`}>{s.label}</h2><span className="tiny muted">Businesses see “{s.seenAs}”</span></div>
              <div className="opts" role="group" aria-labelledby={`slot-${s.key}`}>
                {s.options.map((o) => (
                  <button key={o.name} type="button" className={"opt" + (picked(s.key) === o.name ? " on" : "")} aria-pressed={picked(s.key) === o.name}
                    onClick={() => { setDraft({ ...draft, [s.key]: o.name }); setRe(""); }}>
                    <b className="small">{o.name}</b><span className="tiny muted">{o.note}{was(s.key) === o.name ? " · now" : ""}</span></button>))}
              </div>
            </div>))}
        </section>
        <div className="stack">
          <section className="panel"><div className="panel-h"><h2 className="h2">What changes</h2></div><div className="pad" aria-live="polite">
            {impact.map(([l, a, b]) => <div className="kv" key={l}><span>{l}</span><b className="num">{a} → {b}</b></div>)}
            {changed.map((s) => <div className="kv" key={s.key}><span>{s.label}</span><b>{label(s.key, was(s.key))} → {label(s.key, picked(s.key))}</b></div>)}
            {!changed.length && <p className="small muted" style={{ paddingTop: 10 }}>Nothing changed yet.</p>}
            {!isBiz && <p className="small muted" style={{ paddingTop: 10 }}>Businesses with their own choice keep it.</p>}
          </div></section>
          <section className="panel pad stack">
            <div className="field"><label htmlFor="rw">Reason (saved in the audit log)</label>
              <input id="rw" className="input" autoComplete="off" maxLength={500} value={why} aria-invalid={!!re} aria-describedby={re ? "rwe" : undefined} onChange={(e) => { setWhy(e.target.value); setRe(""); }} />
              {re && <p className="ferr" id="rwe" role="alert">{re}</p>}</div>
            <div className="row"><button type="button" className="btn lime" onClick={save}>{isBiz ? "Save routing" : "Save platform default"}</button><button type="button" className="btn ghost" onClick={reset}>Reset choices</button></div>
            <span className="small muted">Goes live straight away.</span>
          </section>
        </div>
      </div>
    </>
  );
}
