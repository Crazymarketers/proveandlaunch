"use client";
/**
 * Design: My profile (3.16), client part. Personal details, notifications and security for the signed-in person.
 * Every change is checked again on the server; the password fields are never kept after submitting.
 */

import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { PasswordInput } from "@/components/ui/PasswordInput";
import { TwoStepOff } from "@/components/ui/TwoStepOff";
import { twoStepLabel, type TwoStepView } from "@/components/ui/two-step-label";
import { changeMyPassword, saveMyProfile, signOutOtherDevices } from "../workspace-actions";

type Notify = Record<string, Record<string, boolean>>;
type Props = {
  p: { name: string; email: string | null; role: string; jobTitle: string; phone: string; timeZone: string; workStart: string; workEnd: string; signature: string; notify: Notify; mfa: boolean;
    devices: { label: string; lastSeen: string; current: boolean }[] };
  zones: string[]; topics: [string, string][]; channels: [string, string][]; readOnly: boolean;
  /** The person's own two-step sign-in, with whether their role or business requires it. */
  twoStep: TwoStepView;
};
const initials = (n: string) => n.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();

/** The rep's own settings: profile, time zone, notifications and two-step sign-in. */
export function ProfileView({ p, zones, topics, channels, readOnly, twoStep }: Props) {
  const { run, fire, pending } = useRun();
  const confirm = useConfirm();
  const [f, setF] = useState({ name: p.name, jobTitle: p.jobTitle, phone: p.phone, timeZone: p.timeZone, workStart: p.workStart, workEnd: p.workEnd, signature: p.signature });
  const [notify, setNotify] = useState<Notify>(p.notify);
  const [dirty, setDirty] = useState(false);
  const [err, setErr] = useState<{ field?: string; msg: string } | null>(null);
  const [pw, setPw] = useState<null | { current: string; next: string; err?: { field: string; msg: string } }>(null);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => { setF({ ...f, [k]: e.target.value }); setDirty(true); setErr(null); };
  const fe = (k: string) => (err?.field === k ? { "aria-invalid": true, "aria-describedby": `pf-${k}-e` } : {});
  const errFor = (k: string) => err?.field === k ? <p className="ferr" id={`pf-${k}-e`} role="alert">{err.msg}</p> : null;

  async function save() {
    let failed: { field?: string; error: string } | null = null;
    await run(saveMyProfile({ ...f, notify }), { onOk: () => setDirty(false), onFail: (r) => { failed = r; } });
    if (failed) setErr({ field: (failed as { field?: string }).field, msg: (failed as { error: string }).error });
  }
  async function changePw() {
    if (!pw) return;
    let failed: { field?: string; error: string } | null = null;
    await run(changeMyPassword({ current: pw.current, next: pw.next }), { onOk: () => setPw(null), onFail: (r) => { failed = r; } });
    if (failed) setPw({ current: "", next: "", err: { field: (failed as { field?: string }).field ?? "next", msg: (failed as { error: string }).error } });
  }

  return (
    <div className="stack s20">
      <div className="g2" style={{ alignItems: "start" }}>
        <section className="card" aria-labelledby="pd-h">
          <h2 id="pd-h">Personal details</h2>
          <div className="row" style={{ gap: 12 }}><span className="ini" style={{ width: 56, height: 56, fontSize: 18 }} aria-hidden="true">{initials(f.name || p.name)}</span>
            <span><b>{p.name}</b><br /><span className="small muted">{p.email ?? "Signs in with a username"} · {p.role}</span></span></div>
          <div className="field"><label htmlFor="pf-name">Name</label><input id="pf-name" className="input" value={f.name} maxLength={80} onChange={set("name")} disabled={readOnly} {...fe("name")} />{errFor("name")}</div>
          <div className="field"><label htmlFor="pf-title">Job title</label><input id="pf-title" className="input" value={f.jobTitle} maxLength={80} placeholder="Account executive" onChange={set("jobTitle")} disabled={readOnly} {...fe("jobTitle")} />{errFor("jobTitle")}</div>
          <div className="field"><label htmlFor="pf-phone">Phone</label><input id="pf-phone" className="input" type="tel" inputMode="tel" value={f.phone} maxLength={30} placeholder="+1 …" onChange={set("phone")} disabled={readOnly} {...fe("phone")} />{errFor("phone")}</div>
          <div className="g2" style={{ gap: 12, gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,180px),1fr))" }}>
            <div className="field"><label htmlFor="pf-tz">Time zone</label>
              <select id="pf-tz" className="select" value={f.timeZone} onChange={set("timeZone")} disabled={readOnly} {...fe("timeZone")}>{zones.map((z) => <option key={z}>{z}</option>)}</select>{errFor("timeZone")}</div>
            <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}><legend className="flabel" style={{ fontWeight: 600, marginBottom: 6 }}>Working hours</legend>
              <div className="stack s8">
                <input className="input" type="time" aria-label="Start" value={f.workStart} onChange={set("workStart")} disabled={readOnly} {...fe("workStart")} />
                <input className="input" type="time" aria-label="End" value={f.workEnd} onChange={set("workEnd")} disabled={readOnly} {...fe("workEnd")} />
              </div>{errFor("workStart")}{errFor("workEnd")}</fieldset>
          </div>
          <div className="field"><label htmlFor="pf-sig">Email signature</label>
            <textarea id="pf-sig" className="textarea" rows={3} style={{ paddingTop: 10 }} maxLength={600} value={f.signature} placeholder={`${p.name} · your business`} onChange={set("signature")} disabled={readOnly} {...fe("signature")} />{errFor("signature")}
            <span className="tiny muted">Added under the emails you send to leads from your own mailbox, above your business’s footer.</span></div>
        </section>

        <div className="stack s20">
          <section className="card" aria-labelledby="nt-h">
            <h2 id="nt-h">Notifications</h2>
            <table className="tbl" style={{ border: 0 }}>
              <thead><tr><th style={{ paddingLeft: 0 }}>Tell me about</th>{channels.map(([k, l]) => <th key={k} style={{ textAlign: "center" }}>{l}</th>)}</tr></thead>
              <tbody>{topics.map(([t, l]) => (
                <tr key={t}><td style={{ paddingLeft: 0 }}>{l}</td>{channels.map(([ch, cl]) => {
                  const on = !!notify[t]?.[ch];
                  return <td key={ch} style={{ textAlign: "center" }}><button type="button" className={on ? "tag ink" : "tag ghost"} style={{ width: 32, height: 32, minHeight: 32, padding: 0, borderRadius: "50%", justifyContent: "center", cursor: "pointer", color: on ? "#D5F500" : undefined }} aria-pressed={on} aria-label={`${l} by ${cl.toLowerCase()}`} disabled={readOnly}
                    onClick={() => { setNotify({ ...notify, [t]: { ...notify[t], [ch]: !on } }); setDirty(true); }}>{on ? "✓" : "—"}</button></td>;
                })}</tr>
              ))}</tbody>
            </table>
            <span className="tiny muted">In-app notices show today. Email and text notices follow these choices once they’re switched on for your business.</span>
          </section>

          <section className="card" aria-labelledby="sec-h">
            <h2 id="sec-h">Security</h2>
            <div className="rule-row"><span className="small">Password</span>{!pw && <button type="button" className="btn sm" onClick={() => setPw({ current: "", next: "" })}>Change password</button>}</div>
            {pw && (
              <form className="stack s8" onSubmit={(e) => { e.preventDefault(); void changePw(); }} noValidate>
                <div className="field"><label htmlFor="pw-cur">Current password</label><PasswordInput id="pw-cur" value={pw.current} maxLength={256} autoComplete="current-password" onChange={(e) => setPw({ ...pw, current: e.target.value, err: undefined })}
                  aria-invalid={pw.err?.field === "current"} aria-describedby={pw.err?.field === "current" ? "pw-e" : undefined} /></div>
                <div className="field"><label htmlFor="pw-new">New password</label><PasswordInput id="pw-new" value={pw.next} maxLength={256} autoComplete="new-password" onChange={(e) => setPw({ ...pw, next: e.target.value, err: undefined })}
                  aria-invalid={pw.err?.field === "next"} aria-describedby={pw.err?.field === "next" ? "pw-e" : "pw-h"} /><span className="tiny muted" id="pw-h">At least 12 characters. A short sentence works well.</span></div>
                {pw.err && <p className="ferr" id="pw-e" role="alert">{pw.err.msg}</p>}
                <span className="row" style={{ gap: 8 }}><button type="submit" className="btn sm" disabled={pending || !pw.current || !pw.next}>Save new password</button><button type="button" className="btn ghost sm" onClick={() => setPw(null)}>Cancel</button></span>
              </form>
            )}
            <div className="rule-row"><span className="small">Two-step sign-in</span><span className={twoStep.on ? "tag ok" : "tag ghost"}>{twoStepLabel(twoStep)}</span></div>
            {twoStep.on && <span style={{ alignSelf: "flex-start" }}><TwoStepOff status={twoStep} /></span>}
            <div className="rule-row" style={{ alignItems: "flex-start" }}><span className="small">Signed in on</span>
              <span className="tiny muted" style={{ textAlign: "right" }}>{p.devices.map((d, i) => <span key={i}>{d.current ? "This browser · now" : `${d.label} · ${d.lastSeen}`}<br /></span>)}</span></div>
            <button type="button" className="btn sm" style={{ alignSelf: "flex-start" }} disabled={pending || p.devices.filter((d) => !d.current).length === 0}
              onClick={() => confirm.ask({ title: "Sign out everywhere else?", description: "Every other browser and phone signed in as you is signed out now. This one stays signed in.", verb: "Sign out others" },
                async () => { await fire(signOutOtherDevices()); })}>Sign out everywhere else</button>
          </section>
        </div>
      </div>
      <div className="row" style={{ justifyContent: "flex-end", gap: 12 }}>
        <span className="small muted" aria-live="polite">{dirty ? "Unsaved changes" : "All changes saved"}</span>
        <button type="button" className="btn lime" disabled={pending || !dirty || readOnly} onClick={save}>Save changes</button>
      </div>
      {confirm.dialog}
    </div>
  );
}
