/**
 * The one-time form on `/setup` that creates the first super admin. Client side only collects; the server checks
 * the setup token and refuses once a super admin exists.
 */
"use client";
import Link from "next/link";
import { useState, useTransition } from "react";
import type { FirstAdminErrors } from "@/platform/identity/first-admin";
import { submitSetup } from "./actions";

const foc = (id: string) => setTimeout(() => document.getElementById(id)?.focus(), 30);
const ORDER = ["token", "name", "email", "password"] as const;
const IDS = { token: "tk", name: "nm", email: "em", password: "pw" } as const;

/** Staff sign-in layout (flow-sa-01-staffsignin), used once to create the first super admin. */
export function FirstAdmin({ domain }: { domain: string }) {
  const [v, setV] = useState({ token: "", name: "", email: "", password: "" });
  const [err, setErr] = useState<FirstAdminErrors>({});
  const [state, setState] = useState<"form" | "done" | "closed">("form");
  const [busy, go] = useTransition();
  const re = new RegExp(`^[^\\s@]+@${domain.replace(/\./g, "\\.")}$`, "i");

  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement>) => { setV({ ...v, [k]: e.target.value }); setErr({ ...err, [k]: undefined, form: undefined }); };
  const submit = (ev: React.FormEvent) => {
    ev.preventDefault();
    const local: FirstAdminErrors = {};
    if (!v.token) local.token = "Paste the setup key.";
    if (!v.name.trim()) local.name = "Enter your name.";
    if (!re.test(v.email.trim())) local.email = `Enter your staff email, like name@${domain}.`;
    if (v.password.length < 12) local.password = "Use at least 12 characters.";
    const first = ORDER.find((k) => local[k]);
    if (first) { setErr(local); foc(IDS[first]); return; }
    go(async () => {
      const r = await submitSetup(v.token, v.name, v.email, v.password);
      if (r.ok) { setState("done"); setV({ token: "", name: "", email: "", password: "" }); foc("ok"); return; }
      if ("closed" in r) { setState("closed"); foc("ok"); return; }
      setErr(r.errors); setV({ ...v, password: "" });
      const f = ORDER.find((k) => r.errors[k]);
      foc(f ? IDS[f] : "tk");
    });
  };
  const field = (k: keyof typeof IDS, label: string, props: React.InputHTMLAttributes<HTMLInputElement>, hint?: string) => (
    <div className="field"><label htmlFor={IDS[k]}>{label}</label>
      <input id={IDS[k]} className="input" value={v[k]} onChange={set(k)} aria-invalid={!!err[k]} aria-describedby={err[k] ? IDS[k] + "x" : hint ? IDS[k] + "h" : undefined} {...props} />
      {hint && !err[k] && <p className="small muted" id={IDS[k] + "h"}>{hint}</p>}
      {err[k] && <p className="ferr" id={IDS[k] + "x"} role="alert">{err[k]}</p>}</div>
  );

  return (
    <div className="pc" style={{ display: "flex", flexWrap: "wrap", minHeight: "100vh", background: "#F8F7F4" }}><a className="skip" href="#main">Skip to the form</a>
      <section style={{ flex: "1 1 420px", background: "#0B0B0A", color: "#F8F7F4", padding: "56px", display: "flex", flexDirection: "column", justifyContent: "space-between", gap: "48px", borderRight: "3px solid #D5F500" }}><span className="wm">CONSOLE</span><div className="stack" style={{ gap: "16px" }}><span className="tag lime" style={{ alignSelf: "flex-start" }}>Platform · first-time setup</span><h1 className="display d-l">Set up the console.</h1></div><span className="tiny" style={{ color: "#A3A399" }}>This page works once, then closes.</span></section>
      <main id="main" style={{ flex: "1 1 420px", display: "flex", alignItems: "center", justifyContent: "center", padding: "40px 24px" }}><div className="stack" style={{ width: "min(400px, 100%)", gap: "20px" }} aria-busy={busy}>
        {state === "form" && (
          <form className="stack" style={{ gap: 20 }} onSubmit={submit} noValidate>
            <h2 className="h1">Create the super admin</h2>
            <p className="muted">You’re the first person on the platform. You’ll set up two-step sign-in the first time you sign in.</p>
            {err.form && <p className="ferr" role="alert">{err.form}</p>}
            {field("token", "Setup key", { type: "password", autoComplete: "off", spellCheck: false, maxLength: 512 }, "The SETUP_TOKEN value from the server settings.")}
            {field("name", "Your name", { type: "text", autoComplete: "name", maxLength: 120 })}
            {field("email", "Staff email", { type: "email", autoComplete: "username", spellCheck: false, maxLength: 320, onBlur: () => { if (v.email && !re.test(v.email.trim())) setErr({ ...err, email: `Enter your staff email, like name@${domain}.` }); } })}
            {field("password", "Password", { type: "password", autoComplete: "new-password", maxLength: 256 }, "At least 12 characters.")}
            <button className="btn lime wide" type="submit" disabled={busy}>{busy ? "Creating account…" : "Create super admin"}</button>
          </form>
        )}
        {state === "done" && (
          <div className="stack" style={{ gap: 16 }} role="status">
            <h2 className="h1" id="ok" tabIndex={-1}>Your account is ready</h2>
            <p className="muted">Sign in to set up your authenticator app. This setup page is now closed. Remove SETUP_TOKEN from the server settings.</p>
            <Link className="btn lime wide" href="/staff-sign-in">Go to staff sign-in</Link>
          </div>
        )}
        {state === "closed" && (
          <div className="stack" style={{ gap: 16 }} role="alert">
            <h2 className="h1" id="ok" tabIndex={-1}>Setup is already done</h2>
            <p className="muted">A super admin exists, so this page is closed. Sign in instead, or ask that person to add you.</p>
            <Link className="btn lime wide" href="/staff-sign-in">Go to staff sign-in</Link>
          </div>
        )}
      </div></main>
    </div>
  );
}
