/**
 * The first business sign-up steps on `/sign-up` (details, email code). Client side only collects and shows;
 * the server checks every answer again.
 */
"use client";
import Link from "next/link";
import { useState, useTransition } from "react";
import { AuthFrame } from "@/components/business/AuthFrame";
import { sendNewCode, submitCode, submitSignup, type SignupStep } from "./actions";
import { PasswordInput } from "@/components/ui/PasswordInput";
import { CodeInput } from "@/components/ui/CodeInput";

const okMail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e.trim());
const foc = (id: string) => setTimeout(() => document.getElementById(id)?.focus(), 30);

/** Design: flow-biz-01-signup. Validation shows on blur and on submit; the server checks again. */
export function SignUp({ start, referral = null, reseller = null }: { start: SignupStep; referral?: string | null; reseller?: string | null }) {
  const [s, setS] = useState<SignupStep>(start);
  const [n, setN] = useState(""); const [e, setE] = useState(start.step === "c" ? start.email : ""); const [p, setP] = useState(""); const [c, setC] = useState("");
  const [err, setErr] = useState<{ en?: string; ee?: string; ep?: string }>({});
  const [busy, go] = useTransition();
  const vn = () => (n.trim() ? "" : "Enter your full name.");
  const ve = () => (okMail(e) ? "" : "Enter an email like name@business.com.");
  const vp = () => (p.length >= 12 ? "" : "Use 12 characters or more. A short sentence works well.");
  const f = s.step === "f" ? { en: s.en ?? err.en, ee: s.ee ?? err.ee, ep: s.ep ?? err.ep } : {};
  const ec = s.step === "c" ? s.ec : undefined;
  const after = (next: SignupStep) => {
    setS(next);
    if (next.step === "f") foc(next.en ? "n" : next.ee ? "e" : "p");
    if (next.step === "c") { setC(""); foc("c"); }
  };

  const create = (ev: React.FormEvent) => {
    ev.preventDefault();
    const a = vn(), b = ve(), d = vp();
    if (a || b || d) { setS({ step: "f" }); setErr({ en: a, ee: b, ep: d }); foc(a ? "n" : b ? "e" : "p"); return; }
    go(async () => { const r = await submitSignup(n, e, p, referral, reseller); if (r.step !== "f") setP(""); after(r); });
  };
  const verify = (ev: React.FormEvent) => {
    ev.preventDefault();
    if (c.length !== 6) { setS({ step: "c", email: e, ec: "Enter all 6 digits from the email." }); foc("c"); return; }
    go(async () => after(await submitCode(c)));
  };
  const back = () => { setS({ step: "f" }); setErr({}); foc("e"); };

  return (
    <AuthFrame title="Find buyers. Sell more." lede="Set up in three short steps.">
      {s.step === "f" && (
        <form noValidate onSubmit={create} aria-busy={busy}>
          <h2 className="h1">Create your account</h2>
          <div className="field"><label htmlFor="n">Full name</label>
            <input id="n" className="input" value={n} onChange={(x) => { setN(x.target.value); setErr({ ...err, en: "" }); setS({ step: "f" }); }} aria-invalid={!!f.en} aria-describedby={f.en ? "nx" : undefined} autoComplete="name" maxLength={200} onBlur={() => n && setErr({ ...err, en: vn() })} />
            {f.en && <p className="ferr" id="nx" role="alert">{f.en}</p>}</div>
          <div className="field"><label htmlFor="e">Work email</label>
            <input id="e" className="input" value={e} onChange={(x) => { setE(x.target.value); setErr({ ...err, ee: "" }); setS({ step: "f" }); }} aria-invalid={!!f.ee} aria-describedby={f.ee ? "ex" : undefined} type="email" autoComplete="email" spellCheck={false} maxLength={320} onBlur={() => e && setErr({ ...err, ee: ve() })} />
            {f.ee && <p className="ferr" id="ex" role="alert">{f.ee}</p>}</div>
          <div className="field"><label htmlFor="p">Password</label>
            <PasswordInput id="p" className="input" value={p} onChange={(x) => { setP(x.target.value); setErr({ ...err, ep: "" }); setS({ step: "f" }); }} aria-invalid={!!f.ep} aria-describedby={f.ep ? "px" : "ph"} autoComplete="new-password" maxLength={256} onBlur={() => p && setErr({ ...err, ep: vp() })} />
            {f.ep && <p className="ferr" id="px" role="alert">{f.ep}</p>}</div>
          <span className="small muted" id="ph">At least 12 characters.</span>
          <button className="btn lime wide" type="submit" disabled={busy}>Create account</button>
          <span className="small">Already have one? <Link href="/sign-in">Sign in</Link></span>
          <span className="tiny muted">Read our <Link href="/terms">Terms of Service</Link>.</span>
        </form>
      )}
      {s.step === "c" && (
        <form noValidate onSubmit={verify} aria-busy={busy}>
          <h2 className="h1">Check your email</h2>
          <p>We sent a 6-digit code to {s.email}.</p>
          <div className="field"><label htmlFor="c">Code</label>
            <CodeInput id="c" value={c} onChange={(d) => { setC(d); if (ec) setS({ ...s, ec: undefined }); }} aria-invalid={!!ec} aria-describedby={ec ? "cx" : undefined} />
            {ec && <p className="ferr" id="cx" role="alert">{ec}</p>}</div>
          <button className="btn lime wide" type="submit" disabled={busy}>Verify email</button>
          <div className="row">
            <button className="btn quiet" type="button" disabled={busy} onClick={() => go(async () => after(await sendNewCode()))}>Send a new code</button>
            <button className="btn quiet" type="button" onClick={back}>Change email</button>
          </div>
          <span className="small muted" role="status">{s.sentT ?? ""}</span>
        </form>
      )}
      {s.step === "x" && (
        <div className="box">
          <h2 className="h1">That email already has an account</h2>
          <p>Sign in to open your business, or use a different email to start a new one.</p>
          <Link className="btn lime wide" href="/sign-in">Sign in</Link>
          <button className="btn ghost wide" type="button" onClick={back}>Use a different email</button>
        </div>
      )}
      {s.step === "d" && (
        <div className="box">
          <h2 className="h1">Email verified</h2>
          <p>Next, tell us about your business.</p>
          <Link className="btn lime wide" href="/sign-up/business">Set up my business</Link>
        </div>
      )}
    </AuthFrame>
  );
}
