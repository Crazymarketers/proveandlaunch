"use client";
/**
 * Owner team page view (client): members and open invitations, seats, and the invite / create-login dialogs.
 */

import Link from "next/link";
import { useCallback, useState, type FormEvent } from "react";
import { Drawer } from "@/components/business/Drawer";
import { OneTimePassword } from "@/components/business/OneTimePassword";
import { useRun } from "@/components/console/useRun";
import * as A from "../actions";
import { PasswordInput } from "@/components/ui/PasswordInput";

/** One team row: a member or an invitation. */
export type Row = { id: string; kind: "user" | "invite"; name: string; email: string; role: string; mfa: string; seen: string; status: "Active" | "Invited" | "Expired" };
const FILTERS = ["Everyone", "Active", "Invited"] as const;
type F = (typeof FILTERS)[number];
const okMail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e.trim());
const stCls = (s: Row["status"]) => "st " + (s === "Active" ? "ok" : s === "Invited" ? "warn" : "bad");
type InviteRole = "sales" | "marketing_lead" | "marketing_member";
const ROLE_HELP: Record<InviteRole, string> = {
  sales: "Sales people see leads, pipeline, calls, email and texts. They don’t see research, billing, team or settings.",
  marketing_lead: "Marketing leads run research and approve what leaves marketing. They see sales results as totals only, never single calls or emails.",
  marketing_member: "Marketing members run research and send work to a lead for approval. They see sales results as totals only.",
};
/** Username someone signs in with, when they have no email: 3 to 40 letters, numbers, dots, dashes or underscores. */
const okLogin = (v: string) => okMail(v) || /^[a-z0-9][a-z0-9._-]{2,39}$/i.test(v.trim());
type Mode = "invite" | "login";
const inF = (r: Row, f: F) => f === "Everyone" || (f === "Active" ? r.status === "Active" : r.status !== "Active");

/** Renders the team table and its actions. Every action is checked again on the server. */
export function TeamView({ rows, seats, used, openInvite }: { rows: Row[]; seats: number; used: number; openInvite: boolean }) {
  const { run, fire, pending } = useRun();
  const [q, setQ] = useState("");
  const [f, setF] = useState<F>("Everyone");
  const [open, setOpen] = useState(openInvite);
  // Stable, so the drawer doesn't move focus back to the first field on every keystroke or error.
  const close = useCallback(() => setOpen(false), []);
  const [n, setN] = useState(""); const [e, setE] = useState(""); const [role, setRole] = useState<InviteRole>("sales");
  const [en, setEn] = useState(""); const [ee, setEe] = useState("");
  // "Create a login now": no email needed. The temporary password is generated unless the owner types one.
  const [mode, setMode] = useState<Mode>("invite");
  const [own, setOwn] = useState(false); const [pw, setPw] = useState(""); const [ep, setEp] = useState("");
  const [made, setMade] = useState<{ login: string; password: string } | null>(null);
  const list = rows.filter((r) => inF(r, f) && (r.name + r.email).toLowerCase().includes(q.trim().toLowerCase()));

  const openI = () => { setN(""); setE(""); setEn(""); setEe(""); setRole("sales"); setPw(""); setEp(""); setOwn(false); setMade(null); setOpen(true); };
  const focus = (id: string) => document.getElementById(id)?.focus();
  const send = async (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (made) return;
    if (mode === "login") return create();
    const a = n.trim() ? "" : "Enter their full name.";
    const c = okMail(e) ? "" : "Enter an email like name@business.com.";
    if (a || c) { setEn(a); setEe(c); document.getElementById(a ? "in" : "ie")?.focus(); return; }
    await run(A.inviteMember({ name: n.trim(), email: e.trim(), role }), {
      onOk: () => setOpen(false),
      undo: (r) => A.withdrawInvite({ id: String(r.data?.id) }),
      onFail: (r) => { const nm = r.field === "name"; (nm ? setEn : setEe)(r.error); document.getElementById(nm ? "in" : "ie")?.focus(); },
    });
  };

  const create = async () => {
    const a = n.trim() ? "" : "Enter their full name.";
    const c = okLogin(e) ? "" : "Enter a work email, or a username of 3 to 40 letters, numbers, dots or dashes.";
    const d = !own || pw.length >= 12 ? "" : "Use 12 characters or more. A short sentence works well.";
    if (a || c || d) { setEn(a); setEe(c); setEp(d); focus(a ? "in" : c ? "ie" : "ip"); return; }
    await run(A.createMemberLogin({ name: n.trim(), login: e.trim(), role, ...(own ? { password: pw } : {}) }), {
      onOk: (r) => { setPw(""); if (r.data?.password) setMade({ login: String(r.data.login), password: String(r.data.password) }); else setOpen(false); },
      onFail: (r) => { const m = r.field === "name" ? [setEn, "in"] as const : r.field === "password" ? [setEp, "ip"] as const : [setEe, "ie"] as const; m[0](r.error); focus(m[1]); },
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
        : <div className="panel empty"><h2 className="h2">Nobody here yet</h2><span className="small">Invite salespeople to find buyers, and marketing to test ideas first.</span><button type="button" className="btn ghost sm" onClick={openI}>Invite someone</button></div>)}

      <Drawer open={open} onClose={close} title={made ? "Login created" : mode === "login" ? "Create a login" : "Invite someone"} focusId={made ? undefined : "in"} onSubmit={send}>
        {made ? <OneTimePassword login={made.login} password={made.password} onDone={() => setOpen(false)} /> : (<>
        <div className="seg" role="group" aria-label="How they get in">
          <button type="button" className={mode === "invite" ? "on" : ""} aria-pressed={mode === "invite"} onClick={() => { setMode("invite"); setEe(""); }}>Email an invite</button>
          <button type="button" className={mode === "login" ? "on" : ""} aria-pressed={mode === "login"} onClick={() => { setMode("login"); setEe(""); }}>Create a login now</button>
        </div>
        <div className="field">
          <label htmlFor="in">Full name</label>
          <input id="in" className="input" value={n} onChange={(x) => { setN(x.target.value); setEn(""); }} aria-invalid={!!en} aria-describedby={en ? "inx" : undefined} autoComplete="off" maxLength={200} />
          {en && <p className="ferr" id="inx" role="alert">{en}</p>}
        </div>
        <div className="field">
          <label htmlFor="ie">{mode === "login" ? "Work email or username" : "Work email"}</label>
          <input id="ie" className="input" type={mode === "login" ? "text" : "email"} autoCapitalize="none" value={e} onChange={(x) => { setE(x.target.value); setEe(""); }} aria-invalid={!!ee} aria-describedby={[ee ? "iex" : "", mode === "login" ? "ieh" : ""].filter(Boolean).join(" ") || undefined} autoComplete="off" spellCheck={false} maxLength={320} />
          {ee && <p className="ferr" id="iex" role="alert">{ee}</p>}
          {mode === "login" && <span className="small muted" id="ieh">No email needed. A username like tunde.ade works too.</span>}
        </div>
        <div className="field">
          <label htmlFor="ir">Role</label>
          <select id="ir" className="select" value={role} onChange={(x) => setRole(x.target.value as InviteRole)} aria-describedby="irh">
            <option value="sales">Sales</option><option value="marketing_lead">Marketing lead</option><option value="marketing_member">Marketing member</option>
          </select>
          <span className="small muted" id="irh">{ROLE_HELP[role]}</span>
        </div>
        {mode === "login" && (
          <div className="field">
            <span className="flabel" id="iph">Temporary password</span>
            <div className="seg" role="group" aria-labelledby="iph">
              <button type="button" className={!own ? "on" : ""} aria-pressed={!own} onClick={() => { setOwn(false); setEp(""); }}>Make one for me</button>
              <button type="button" className={own ? "on" : ""} aria-pressed={own} onClick={() => { setOwn(true); setTimeout(() => focus("ip"), 30); }}>I’ll type one</button>
            </div>
            {own && <>
              <label className="sr-only" htmlFor="ip">Temporary password</label>
              <PasswordInput id="ip" className="input" value={pw} onChange={(x) => { setPw(x.target.value); setEp(""); }} aria-invalid={!!ep} aria-describedby={ep ? "ipx" : "ipn"} autoComplete="new-password" maxLength={256} />
              {ep && <p className="ferr" id="ipx" role="alert">{ep}</p>}
            </>}
            <span className="small muted" id="ipn">They must choose their own password the first time they sign in. Two-step sign-in rules still apply.</span>
          </div>
        )}
        <div className="row"><button className="btn lime" type="submit" disabled={pending} aria-busy={pending}>{mode === "login" ? "Create login" : "Send invite"}</button><button className="btn ghost" type="button" onClick={() => setOpen(false)}>Cancel</button></div>
        </>)}
      </Drawer>
    </>
  );
}
