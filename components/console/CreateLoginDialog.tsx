"use client";
/**
 * "Create a login" dialog (client), used by the console and the owner team page: name, email or username, role and an
 * optional temporary password. The server checks every value and shows the password once.
 */

import { useEffect, useRef, useState } from "react";
import { OneTimePassword } from "@/components/business/OneTimePassword";
import { PasswordInput } from "@/components/ui/PasswordInput";
import { ASSIGNABLE_ROLES, roleLabel, type AssignableRole } from "@/modules/identity/permissions";

type Result = { ok: true; message: string; data?: Record<string, unknown> } | { ok: false; error: string; field?: string };
type Run = (p: Promise<Result>, opts?: { onOk?: (r: Extract<Result, { ok: true }>) => void }) => Promise<string | void>;
/** A role a new login can get. */
export type LoginRole = "owner" | AssignableRole;
/** What the dialog sends. */
export type CreateLoginInput = { name: string; login: string; role?: LoginRole; password?: string; reason: string };

const okMail = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.trim());
const okUser = (v: string) => /^[a-z0-9][a-z0-9._-]{2,39}$/i.test(v.trim());
const ROLES: [LoginRole, string][] = (["owner", ...ASSIGNABLE_ROLES] as const).map((r) => [r, roleLabel(r)]);

/**
 * Console dialog: platform staff make a login directly (no invitation email). For a business (any role, owners included)
 * or, with `staffDomain`, another platform staff member. The temporary password is shown once on success.
 */
export function CreateLoginDialog({ title, eyebrow, staffDomain, run, submit, onClose }: {
  title: string; eyebrow: string; staffDomain?: string; run: Run; submit: (i: CreateLoginInput) => Promise<Result>; onClose: () => void;
}) {
  const staff = !!staffDomain;
  const [name, setName] = useState(""); const [login, setLogin] = useState(""); const [role, setRole] = useState<LoginRole>("sales");
  const [own, setOwn] = useState(false); const [pw, setPw] = useState(""); const [why, setWhy] = useState("");
  const [err, setErr] = useState<Partial<Record<"name" | "login" | "pw" | "why" | "form", string>>>({});
  const [made, setMade] = useState<{ login: string; password: string } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(null);
  useEffect(() => {
    opener.current = document.activeElement;
    document.getElementById("cl-n")?.focus();
    return () => { (opener.current as HTMLElement | null)?.focus?.(); };
  }, []);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") { e.stopPropagation(); onClose(); return; }
    if (e.key !== "Tab" || !box.current) return;
    const f = Array.from(box.current.querySelectorAll<HTMLElement>("select,input,button")).filter((x) => !x.hasAttribute("disabled"));
    const a = f[0], z = f[f.length - 1];
    if (e.shiftKey && document.activeElement === a) { e.preventDefault(); z.focus(); }
    else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); }
  };
  const go = async () => {
    const v = login.trim();
    const e: typeof err = {
      name: name.trim() ? undefined : "Enter their full name.",
      login: staff ? (okMail(v) && v.toLowerCase().endsWith("@" + staffDomain!.toLowerCase()) ? undefined : `Enter their staff email, like name@${staffDomain}.`)
        : role === "owner" ? (okMail(v) ? undefined : "An owner needs a work email: receipts and billing go there.")
        : (okMail(v) || okUser(v) ? undefined : "Enter a work email, or a username of 3 to 40 letters, numbers, dots or dashes."),
      pw: !own || pw.length >= 12 ? undefined : "Use 12 characters or more. A short sentence works well.",
      why: why.trim() ? undefined : "Add a short reason. It’s saved in the audit log.",
    };
    setErr(e);
    const first = (["name", "login", "pw", "why"] as const).find((k) => e[k]);
    if (first) { document.getElementById({ name: "cl-n", login: "cl-l", pw: "cl-p", why: "cl-w" }[first])?.focus(); return; }
    const fail = await run(submit({ name: name.trim(), login: v, ...(staff ? {} : { role }), ...(own ? { password: pw } : {}), reason: why.trim() }), {
      onOk: (r) => { setPw(""); if (r.data?.password) setMade({ login: String(r.data.login), password: String(r.data.password) }); else onClose(); },
    });
    if (fail) setErr({ form: fail });
  };
  const field = (id: string, k: keyof typeof err) => ({ id, "aria-invalid": !!err[k], "aria-describedby": err[k] ? id + "-e" : undefined });
  const msg = (id: string, k: keyof typeof err) => err[k] && <p className="ferr" id={id + "-e"} role="alert">{err[k]}</p>;
  return (
    <div className="scrim" onKeyDown={onKey}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="cl-h" ref={box}>
        <div className="modal-h"><div className="stack s4"><span className="eyebrow">{eyebrow}</span><h3 className="h1" id="cl-h">{made ? "Login created" : title}</h3></div></div>
        {made ? <div className="modal-b"><OneTimePassword login={made.login} password={made.password} onDone={onClose} /></div> : (<>
        <div className="modal-b">
          <div className="field"><label htmlFor="cl-n">Full name</label>
            <input {...field("cl-n", "name")} className="input" autoComplete="off" maxLength={200} value={name} onChange={(e) => { setName(e.target.value); setErr({ ...err, name: undefined }); }} />{msg("cl-n", "name")}</div>
          {!staff && <div className="field"><label htmlFor="cl-r">Role</label>
            <select id="cl-r" className="select" value={role} onChange={(e) => { setRole(e.target.value as LoginRole); setErr({ ...err, login: undefined }); }}>
              {ROLES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>}
          <div className="field"><label htmlFor="cl-l">{staff ? "Staff email" : role === "owner" ? "Work email" : "Work email or username"}</label>
            <input {...field("cl-l", "login")} className="input" autoCapitalize="none" autoComplete="off" spellCheck={false} maxLength={320} value={login} onChange={(e) => { setLogin(e.target.value); setErr({ ...err, login: undefined }); }} />{msg("cl-l", "login")}</div>
          <div className="field"><span className="flabel" id="cl-ph">Temporary password</span>
            <div className="seg" role="group" aria-labelledby="cl-ph">
              <button type="button" className={!own ? "on" : ""} aria-pressed={!own} onClick={() => { setOwn(false); setErr({ ...err, pw: undefined }); }}>Make one for me</button>
              <button type="button" className={own ? "on" : ""} aria-pressed={own} onClick={() => { setOwn(true); setTimeout(() => document.getElementById("cl-p")?.focus(), 30); }}>I’ll type one</button></div>
            {own && <><label className="sr-only" htmlFor="cl-p">Temporary password</label>
              <PasswordInput {...field("cl-p", "pw")} className="input" autoComplete="new-password" maxLength={256} value={pw} onChange={(e) => { setPw(e.target.value); setErr({ ...err, pw: undefined }); }} />{msg("cl-p", "pw")}</>}
            <span className="small muted">{staff ? "They set up two-step sign-in, then choose their own password." : "They choose their own password the first time they sign in. Two-step sign-in rules still apply."}</span></div>
          <div className="field"><label htmlFor="cl-w">Reason for the audit log</label>
            <input {...field("cl-w", "why")} className="input" autoComplete="off" maxLength={500} value={why} onChange={(e) => { setWhy(e.target.value); setErr({ ...err, why: undefined }); }} />{msg("cl-w", "why")}</div>
          {err.form && <p className="ferr" role="alert">{err.form}</p>}
        </div>
        <div className="modal-f"><button type="button" className="btn ghost" onClick={onClose}>Cancel</button><button type="button" className="btn lime" onClick={go}>Create login</button></div>
        </>)}
      </div>
    </div>
  );
}
