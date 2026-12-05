"use client";
/**
 * Console support access view (client): request time-limited, read-only access to a business (the owner approves).
 */

import Link from "next/link";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { requestAccess, updateAccess } from "../../actions";

type Props = {
  initial: string; canSimulate: boolean;
  businesses: { id: string; name: string; owner: string }[];
  requests: { id: string; business: string; line: string; status: string }[];
};
const cls = (s: string) => "st " + (s === "Approved" || s === "Open" ? "ok" : s === "Waiting for consent" ? "warn" : "off");

/** Renders support access requests and the request form. */
export function AccessView({ initial, canSimulate, businesses, requests }: Props) {
  const { run, fire } = useRun();
  const [co, setCo] = useState(initial);
  const [why, setWhy] = useState("");
  const [err, setErr] = useState("");
  const owner = businesses.find((b) => b.id === co)?.owner ?? "the owner";
  const send = async () => {
    if (why.trim().length < 8) return setErr("Say why in a few words. The owner reads this.");
    const e = await run(requestAccess({ tenantId: co, reason: why.trim() }), { onOk: () => setWhy("") });
    if (e) setErr(e);
  };
  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb"><Link href="/console/oversight">Customer data oversight</Link></nav>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Consent</span><h1 className="display d-m">Support access</h1><p className="lede">Ask a business’s owner to let you look inside. They see your reason and can refuse.</p></div></div>
      <div className="split r">
        <section className="panel pad stack" style={{ alignSelf: "start" }}><h2 className="h2">New request</h2>
          {businesses.length ? (<>
            <div className="field"><label htmlFor="ac">Business</label><select id="ac" className="select" value={co} onChange={(e) => { setCo(e.target.value); setErr(""); }}>
              {businesses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></div>
            <div className="field"><label htmlFor="aw">Reason {owner} will see</label>
              <textarea id="aw" className="textarea" maxLength={500} value={why} aria-invalid={!!err} aria-describedby={err ? "aw-e" : undefined} onChange={(e) => { setWhy(e.target.value); setErr(""); }}></textarea></div>
            {err && <p className="err-t" id="aw-e" role="alert">{err}</p>}
            <button type="button" className="btn lime" onClick={send}>Send request</button>
            <span className="small muted">Read-only, 60 minutes, and logged.</span>
          </>) : <span className="small muted">There are no businesses to ask yet.</span>}
        </section>
        <section className="panel"><div className="panel-h"><h2 className="h2">Requests</h2></div><div className="list">
          {requests.map((r) => (
            <div className="li" key={r.id}><span className="grow"><b className="small">{r.business}</b><small>{r.line}</small></span><span className={cls(r.status)}>{r.status}</span>
              {(r.status === "Approved" || r.status === "Open") && <Link className="btn lime sm" href="/console/oversight">Go to session</Link>}
              {r.status === "Waiting for consent" && (
                <span className="row" style={{ gap: 6 }}>
                  <button type="button" className="btn ghost sm" onClick={() => fire(updateAccess({ id: r.id, to: "cancelled" }))}>Cancel</button>
                  {canSimulate && <button type="button" className="btn ghost sm" onClick={() => fire(updateAccess({ id: r.id, to: "approved" }))}>Simulate owner’s yes</button>}
                </span>)}
            </div>))}
          {!requests.length && <div className="empty"><b className="h2">No requests yet</b><span className="small">Requests you send show here with the owner’s answer.</span></div>}
        </div></section>
      </div>
    </>
  );
}
