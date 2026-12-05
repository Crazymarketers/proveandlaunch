"use client";
/**
 * Console security alert view (client): the alert's details and timeline, with investigate, sign the person out and
 * close.
 */

import Link from "next/link";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import { setAlertStatus, signOutPerson } from "../../actions";

/** What the alert page passes in. */
export type AlertProps = {
  a: { id: string; title: string; kind: string; when: string; status: string; who: string; signedOut: boolean; canSignOut: boolean };
  org: string; tenantId: string | null;
  timeline: { w: string; t: string }[];
  details: (readonly [string, string])[];
};

/** Renders one alert and its actions. */
export function AlertView({ a, org, tenantId, timeline, details }: AlertProps) {
  const { run, fire } = useRun();
  const { ask, dialog } = useConfirm();
  const person = a.who.split(" · ")[0];
  const signOut = () => ask({ title: `Sign ${person} out everywhere?`, description: `All their devices at ${org} are signed out. They can come back with a new code.`, verb: "Sign them out", danger: true, needReason: true },
    (reason) => run(signOutPerson({ alertId: a.id, reason })));
  const close = () => ask({ title: "Close this alert?", description: "Say what you found, so the next person understands.", verb: "Close alert", needReason: true },
    (reason) => run(setAlertStatus({ id: a.id, to: "closed", reason }), { undo: (r) => setAlertStatus({ id: a.id, to: (r.data?.previous === "investigating" ? "investigating" : "open") }) }));
  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb"><Link href="/console/security">Security alerts</Link></nav>
      <div className="ph"><div className="ph-l"><span className="eyebrow">{a.kind} · {a.when}</span><h1 className="display d-m">{a.title}</h1><p className="lede">{a.who} at {org}</p></div>
        <div className="ph-r"><span className="tag ink">{a.status}</span></div></div>
      <div className="split">
        <div className="stack" style={{ gap: 24 }}>
          <section className="panel"><div className="panel-h"><h2 className="h2">What happened</h2></div><div className="pad">
            {timeline.length ? <div className="tl2">{timeline.map((e, i) => <div key={i}><span className="w">{e.w}</span><span>{e.t}</span></div>)}</div>
              : <span className="small muted">No step-by-step record for this alert.</span>}
          </div></section>
          <section className="panel"><div className="panel-h"><h2 className="h2">Details</h2></div><div className="pad">
            {details.map(([l, v]) => <div className="kv" key={l}><span>{l}</span><b>{v}</b></div>)}</div></section>
        </div>
        <section className="panel pad stack" style={{ gap: 16, alignSelf: "start" }}><h2 className="h2">What to do</h2>
          {a.canSignOut && !a.signedOut && <button type="button" className="btn lime" onClick={signOut}>Sign this person out</button>}
          {a.signedOut && <div className="notice lime" role="status"><span>Signed out everywhere. They need a new code to come back.</span></div>}
          {a.status === "Open" && <button type="button" className="btn ghost" onClick={() => fire(setAlertStatus({ id: a.id, to: "investigating" }))}>Start investigating</button>}
          {a.status !== "Closed" && <button type="button" className="btn ghost" onClick={close}>Close alert</button>}
          {a.status === "Closed" && <button type="button" className="btn ghost" onClick={() => fire(setAlertStatus({ id: a.id, to: "open" }))}>Reopen alert</button>}
          {tenantId && <Link className="small" href={`/console/businesses/${tenantId}`}>Open {org}</Link>}
          <Link className="small" href="/console/audit">View audit log</Link>
        </section>
      </div>
      {dialog}
    </>
  );
}
