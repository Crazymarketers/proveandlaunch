"use client";
/**
 * Console security alerts list view (client).
 */

import Link from "next/link";
import { useState } from "react";
import { CreateLoginDialog } from "@/components/console/CreateLoginDialog";
import { useRun } from "@/components/console/useRun";
import * as A from "../actions";
import { TwoStepOff } from "@/components/ui/TwoStepOff";
import { twoStepDetail, type TwoStepView } from "@/components/ui/two-step-label";

/** What the security page passes in. */
export type SecurityProps = { rows: { id: string; title: string; kind: string; business: string; who: string; when: string; severity: string; status: string }[] };
const STATUSES = ["Open", "Investigating", "Closed", "All"];
/** The badge class for an alert severity. */
export const sevCls = (s: string) => "st " + ({ High: "bad", Medium: "warn", Low: "off" }[s] ?? "off");

/** Renders the alerts table. */
export function SecurityView({ rows, staffDomain, twoStep = null }: SecurityProps & { staffDomain: string; twoStep?: TwoStepView | null }) {
  const { run } = useRun();
  const [staffOpen, setStaffOpen] = useState(false);
  const [f, setF] = useState("Open");
  const [k, setK] = useState("All kinds");
  const kinds = Array.from(new Set(rows.map((r) => r.kind)));
  const byKind = rows.filter((r) => k === "All kinds" || r.kind === k);
  const list = byKind.filter((r) => f === "All" || r.status === f);
  const header = <div className="ph"><div className="ph-l"><span className="eyebrow">Protect</span><h1 className="display d-m">Security alerts</h1><p className="lede">Sign-ins, exports and refused requests that don’t look right.</p></div>
    <div className="ph-r"><button type="button" className="btn ghost" onClick={() => setStaffOpen(true)}>Add platform staff</button></div></div>;
  const staffDialog = staffOpen && <CreateLoginDialog title="Add platform staff" eyebrow="Console access · two-step sign-in required" staffDomain={staffDomain} run={run}
    submit={(i) => A.createStaffLogin({ name: i.name, email: i.login, password: i.password, reason: i.reason })} onClose={() => setStaffOpen(false)} />;
  // The signed-in super admin's own two-step sign-in (their account only), under the alerts.
  const mine = <section className="panel" id="my-sign-in" aria-labelledby="my-sign-in-h"><div className="list"><div className="li">
    <span className="grow"><b id="my-sign-in-h">Your two-step sign-in</b><small>{twoStep ? twoStepDetail(twoStep) : "We couldn’t load this right now. Refresh the page to try again."}</small></span>
    {twoStep && <TwoStepOff status={twoStep} />}</div></div></section>;
  if (!rows.length) return (<>{header}<section className="panel empty"><h2 className="h2">No alerts yet</h2><span className="small" style={{ maxWidth: 440 }}>Unusual sign-ins, mass exports and refused requests show up here as they happen.</span><Link className="btn lime" href="/console/audit">View audit log</Link></section>{mine}{staffDialog}</>);
  return (
    <>
      {header}
      <div className="row">
        <div className="seg" role="group" aria-label="Status">{STATUSES.map((s) => <button key={s} type="button" className={f === s ? "on" : ""} aria-pressed={f === s} onClick={() => setF(s)}>{s} {s === "All" ? byKind.length : byKind.filter((r) => r.status === s).length}</button>)}</div>
        <select className="select" style={{ width: 220 }} aria-label="Kind of alert" value={k} onChange={(e) => setK(e.target.value)}><option>All kinds</option>{kinds.map((x) => <option key={x}>{x}</option>)}</select>
      </div>
      <section className="panel"><div className="list">
        {list.map((a) => (
          <Link className="li btnli" href={`/console/security/${a.id}`} style={{ textDecoration: "none" }} key={a.id}>
            <span className={`${sevCls(a.severity)} sev`}>{a.severity}</span><span className="grow"><b>{a.title}</b><small>{a.kind} · {a.business} · {a.who}</small></span>
            <span className="tiny muted" style={{ whiteSpace: "nowrap" }}>{a.when}</span><span className="tag">{a.status}</span></Link>))}
        {!list.length && <div className="empty"><h2 className="h2">Nothing here</h2><span className="small">Choose another status to see other alerts.</span><button type="button" className="btn ghost sm" onClick={() => { setF("All"); setK("All kinds"); }}>Clear all filters</button></div>}
      </div></section>
      {mine}
      {staffDialog}
    </>
  );
}
