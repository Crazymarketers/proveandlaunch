"use client";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { Drawer } from "@/components/business/Drawer";
import { useRun } from "@/components/console/useRun";
import * as A from "../actions";

export type Row = { id: string; kind: "user" | "invite"; name: string; email: string; role: string; mfa: string; seen: string; status: "Active" | "Invited" | "Expired" };
const FILTERS = ["Everyone", "Active", "Invited"] as const;
type F = (typeof FILTERS)[number];
const okMail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e.trim());
const stCls = (s: Row["status"]) => "st " + (s === "Active" ? "ok" : s === "Invited" ? "warn" : "bad");
const inF = (r: Row, f: F) => f === "Everyone" || (f === "Active" ? r.status === "Active" : r.status !== "Active");

export function TeamView({ rows, seats, used, openInvite }: { rows: Row[]; seats: number; used: number; openInvite: boolean }) {
  const { run, fire, pending } = useRun();
  const [q, setQ] = useState("");
  const [f, setF] = useState<F>("Everyone");
  const [open, setOpen] = useState(openInvite);
  const [n, setN] = useState(""); const [e, setE] = useState("");
  const [en, setEn] = useState(""); const [ee, setEe] = useState("");
  const list = rows.filter((r) => inF(r, f) && (r.name + r.email).toLowerCase().includes(q.trim().toLowerCase()));

  const openI = () => { setN(""); setE(""); setEn(""); setEe(""); setOpen(true); };
  const send = async (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const a = n.trim() ? "" : "Enter their full name.";
    const c = okMail(e) ? "" : "Enter an email like name@business.com.";
    if (a || c) { setEn(a); setEe(c); document.getElementById(a ? "in" : "ie")?.focus(); return; }
    await run(A.inviteMember({ name: n.trim(), email: e.trim(), role: "sales_rep" }), {
      onOk: () => setOpen(false),
      undo: (r) => A.withdrawInvite({ id: String(r.data?.id) }),
      onFail: (r) => { const nm = r.field === "name"; (nm ? setEn : setEe)(r.error); document.getElementById(nm ? "in" : "ie")?.focus(); },
    });
  };

  return (
    <>
      <div className="ph">
        <div className="ph-l"><span className="eyebrow">People</span><h1 className="display d-m">Team</h1><p className="lede">{used} of {seats} seats used.</p></div>
        <div className="ph-r"><button type="button" className="btn lime" onClick={openI}>Invite someone</button></div>
      </div>
      <div className="row">
        <input className="input" style={{ width: 260, maxWidth: "100%" }} aria-label="Search people" placeholder="Search people…" autoComplete="off" value={q} onChange={(x) => setQ(x.target.value)} />
        <div className="seg" role="group" aria-label="Status">
          {FILTERS.map((x) => <button key={x} type="button" className={f === x ? "on" : ""} aria-pressed={f === x} onClick={() => setF(x)}>{x} {rows.filter((r) => inF(r, x)).length}</button>)}
        </div>
      </div>
      {list.length > 0 && (
        <div className="tbl-wrap">
          <table className="tbl">
            <thead><tr><th>Person</th><th>Role</th><th>Two-step</th><th>Last seen</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {list.map((r) => (
                <tr key={r.id}>
                  <td><Link href={`/app/team/${r.id}`}>{r.name}</Link><small>{r.email}</small></td>
                  <td>{r.role}</td><td>{r.mfa}</td><td className="muted">{r.seen}</td>
                  <td><span className={stCls(r.status)}>{r.status}</span></td>
                  <td className="acts">
                    {r.kind === "invite" && <button type="button" className="btn ghost sm" disabled={pending} onClick={() => fire(A.resendInvite({ id: r.id }))} aria-label={`Resend invite to ${r.name}`}>Resend invite</button>}
                    <Link className="btn ghost sm" style={{ marginLeft: 6 }} href={`/app/team/${r.id}`} aria-label={`Manage ${r.name}`}>Manage</Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!list.length && (rows.length
        ? <div className="panel empty"><h2 className="h2">Nobody matches</h2><span className="small">Try a shorter name or another status.</span><button type="button" className="btn ghost sm" onClick={() => { setQ(""); setF("Everyone"); }}>Clear all filters</button></div>
        : <div className="panel empty"><h2 className="h2">Nobody here yet</h2><span className="small">Invite a salesperson to start finding buyers.</span><button type="button" className="btn ghost sm" onClick={openI}>Invite someone</button></div>)}

      <Drawer open={open} onClose={() => setOpen(false)} title="Invite someone" focusId="in" onSubmit={send}>
        <div className="field">
          <label htmlFor="in">Full name</label>
          <input id="in" className="input" value={n} onChange={(x) => { setN(x.target.value); setEn(""); }} aria-invalid={!!en} aria-describedby={en ? "inx" : undefined} autoComplete="off" maxLength={200} />
          {en && <p className="ferr" id="inx" role="alert">{en}</p>}
        </div>
        <div className="field">
          <label htmlFor="ie">Work email</label>
          <input id="ie" className="input" type="email" value={e} onChange={(x) => { setE(x.target.value); setEe(""); }} aria-invalid={!!ee} aria-describedby={ee ? "iex" : undefined} autoComplete="off" spellCheck={false} />
          {ee && <p className="ferr" id="iex" role="alert">{ee}</p>}
        </div>
        <div className="field">
          <label htmlFor="ir">Role</label>
          <select id="ir" className="select" defaultValue="Sales"><option>Sales</option></select>
          <span className="small muted">Sales people see leads, pipeline, calls, email and texts. They don’t see billing, team or settings. More roles come later.</span>
        </div>
        <div className="row"><button className="btn lime" type="submit" disabled={pending} aria-busy={pending}>Send invite</button><button className="btn ghost" type="button" onClick={() => setOpen(false)}>Cancel</button></div>
      </Drawer>
    </>
  );
}
