"use client";
/**
 * Console incident view (client): the incident's timeline, affected services and the post-update / resolve actions.
 */

import Link from "next/link";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { advanceIncident, postIncidentUpdate, setIncidentNotify } from "../../actions";

/** What the incident page passes in. */
export type IncidentProps = {
  id: string; title: string; summary: string; started: string; status: string; notify: boolean;
  kpis: (readonly [string, string, string])[];
  updates: { w: string; t: string }[];
  affected: { id: string; name: string; known: boolean; note: string }[];
};

const STAGES = ["Investigating", "Monitoring", "Resolved"];

/** Renders one incident. */
export function IncidentView({ id, title, summary, started, status, notify, kpis, updates, affected }: IncidentProps) {
  const { run, fire } = useRun();
  const [body, setBody] = useState("");
  const [err, setErr] = useState("");
  const [tell, setTell] = useState(notify);
  const toggleNotify = async (on: boolean) => { setTell(on); if (await run(setIncidentNotify({ id, notify: on }))) setTell(!on); };
  const i = STAGES.indexOf(status);
  const resolved = status === "Resolved";
  const stCls = "tag " + (resolved ? "ok" : i === 1 ? "lime" : "alert");
  const post = async () => {
    if (!body.trim()) return setErr("Write what changed first.");
    const e = await run(postIncidentUpdate({ id, body: body.trim() }), { onOk: () => setBody("") });
    if (e) setErr(e);
  };
  const nextLabel = resolved ? "Reopen incident" : i === 0 ? "Mark as monitoring" : "Mark as resolved";

  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb"><Link href="/console/health">System health</Link></nav>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Started {started}</span><h1 className="display d-m">{title}</h1><p className="lede">{summary}</p></div>
        <div className="ph-r"><span className={stCls}>{status}</span></div></div>
      <div className="kpis k4">{kpis.map(([l, v, d]) => <div className="kpi" key={l}><span className="eyebrow">{l}</span><b>{v}</b><span className="delta">{d}</span></div>)}</div>
      <div className="split">
        <section className="panel"><div className="panel-h"><h2 className="h2">Timeline</h2></div><div className="pad stack">
          {!resolved && <>
            <div className="field"><label htmlFor="nu">What changed?</label>
              <textarea id="nu" className="textarea" maxLength={2000} value={body} aria-invalid={!!err} aria-describedby={err ? "nue" : undefined}
                onChange={(e) => { setBody(e.target.value); setErr(""); }} />
              {err && <p className="ferr" id="nue" role="alert">{err}</p>}</div>
            <div className="row between">
              <label className="check small"><input type="checkbox" checked={tell} onChange={(e) => toggleNotify(e.target.checked)} />Show on affected businesses’ status banner</label>
              <button type="button" className="btn lime" onClick={post}>Post update</button></div>
          </>}
          {updates.length ? <div className="tl2">{updates.map((u, k) => <div key={k}><span className="w">{u.w}</span><span>{u.t}</span></div>)}</div>
            : <span className="small muted">No updates yet. The first one you post shows here.</span>}
        </div></section>
        <div className="stack">
          <section className="panel"><div className="panel-h"><h2 className="h2">Move it forward</h2></div><div className="pad stack">
            <div className="steps">{STAGES.map((l, k) => <div key={l} className={"stp" + (k === i ? " on" : k < i ? " done" : "")} aria-current={k === i ? "step" : undefined}><b>{k + 1}</b>{l}</div>)}</div>
            <button type="button" className={"btn" + (resolved ? " ghost" : " lime")} onClick={() => fire(advanceIncident({ id }))}>{nextLabel}</button></div></section>
          <section className="panel"><div className="panel-h"><h2 className="h2">Affected businesses</h2></div>
            {affected.length ? <div className="list">{affected.map((a) => a.known
              ? <Link className="li btnli" key={a.id} href={`/console/businesses/${a.id}`} style={{ textDecoration: "none" }}><span className="grow"><b className="small">{a.name}</b></span><span className="small muted">{a.note}</span></Link>
              : <div className="li" key={a.id}><span className="grow"><b className="small">{a.name}</b></span><span className="small muted">{a.note}</span></div>)}</div>
              : <div className="empty"><h3 className="h2">No business affected</h3><span className="small">Businesses hit by this incident are listed here.</span></div>}
          </section>
        </div>
      </div>
    </>
  );
}
