/**
 * The public opt-out form (`/opt-out`): anyone can stop contact from every business on the platform and ask for
 * deletion. Client side only collects; the server action records it.
 */
"use client";
import { useState, useTransition } from "react";
import { AuthFrame } from "@/components/business/AuthFrame";
import { submitOptOut } from "./actions";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const foc = (id: string) => setTimeout(() => document.getElementById(id)?.focus(), 30);

/** Auth layout (the business sign-in frame). Opting out takes effect at once; deletion is done within 30 days. */
export function OptOut() {
  const [email, setEmail] = useState("");
  const [del, setDel] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<null | { deleted: boolean }>(null);
  const [busy, go] = useTransition();

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!EMAIL.test(email.trim())) { setErr("Enter your email, like name@company.com."); foc("oe"); return; }
    setErr(null);
    go(async () => {
      const r = await submitOptOut(email.trim(), del);
      if (!r.ok) { setErr(r.error); foc("oe"); return; }
      setDone({ deleted: del }); setEmail(""); foc("ok");
    });
  };

  return (
    <AuthFrame title="Stop hearing from us." lede="Opt out of sales calls, emails and texts from every business that uses Prove and Launch.">
      {!done ? (
        <form noValidate onSubmit={submit} aria-busy={busy}>
          <h2 className="h1">Opt out</h2>
          <p className="muted">Enter the email businesses have been contacting you on. It works straight away.</p>
          <div className="field"><label htmlFor="oe">Your email</label>
            <input id="oe" className="input" type="email" value={email} onChange={(x) => { setEmail(x.target.value); setErr(null); }} autoComplete="email" spellCheck={false} maxLength={320}
              aria-invalid={!!err} aria-describedby={err ? "oex" : undefined} onBlur={() => { if (email && !EMAIL.test(email.trim())) setErr("Enter your email, like name@company.com."); }} />
            {err && <p className="ferr" id="oex" role="alert">{err}</p>}</div>
          <label className="check small"><input type="checkbox" checked={del} onChange={(x) => setDel(x.target.checked)} />Also delete everything businesses here hold about me. We may contact you on this email to check it’s really you.</label>
          <button className="btn lime wide" type="submit" disabled={busy}>{busy ? "Opting you out…" : "Opt me out"}</button>
          <p className="tiny muted">To block you we keep only a scrambled fingerprint of your email. If you ask for deletion, we keep your email until that’s done, then forget it.</p>
        </form>
      ) : (
        <div className="box" role="status">
          <h2 className="h1" id="ok" tabIndex={-1}>You’re opted out</h2>
          <p className="muted">No business on Prove and Launch can contact you on that email from now on.{done.deleted ? " We’ll delete what businesses here hold about you within 30 days, after checking it’s really you." : ""}</p>
          <button type="button" className="btn ghost" onClick={() => { setDone(null); setDel(false); foc("oe"); }}>Opt out another email</button>
        </div>
      )}
    </AuthFrame>
  );
}
