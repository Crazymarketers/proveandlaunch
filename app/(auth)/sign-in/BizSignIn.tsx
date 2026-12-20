/**
 * The business sign-in form, used by `/sign-in` and `/sales-sign-in`: password, two-step code or recovery code,
 * and changing a temporary password. Client side only collects and shows; every step is checked on the server.
 */
"use client";
import Link from "next/link";
import { useState, useTransition } from "react";
import { AuthFrame } from "@/components/business/AuthFrame";
import { ChooseOwnPassword } from "../ChooseOwnPassword";
import { forgotPassword, submitCode, submitNewPassword, submitPassword, submitRecovery, type Step } from "./actions";
import { PasswordInput } from "@/components/ui/PasswordInput";
import { CodeInput } from "@/components/ui/CodeInput";

const okMail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e.trim());
/** A username someone made for you: 3 to 40 letters, numbers, dots, dashes or underscores. */
const okLogin = (e: string) => okMail(e) || /^[a-z0-9][a-z0-9._-]{2,39}$/i.test(e.trim());
const foc = (id: string) => setTimeout(() => document.getElementById(id)?.focus(), 30);
type View = Step | { step: "sent"; email: string };

/** Design: flow-biz-03-signin, with the setup and recovery-code steps in the same style as the staff sign-in (the code box is the shared CodeInput). */
/** `sales` is the salespeople's version (3.1, flow-sales-signin): same sign-in, their own headline, and it opens the sales app. */
export function BizSignIn({ start, reset, sales = false }: { start: Step; reset: boolean; sales?: boolean }) {
  const [s, setS] = useState<View>(start);
  const [e, setE] = useState(""); const [p, setP] = useState(""); const [c, setC] = useState(""); const [rec, setRec] = useState("");
  const [local, setLocal] = useState<{ ee?: string; ep?: string; ec?: string }>({});
  const [enrolling, setEnrolling] = useState(start.step === "setup");
  // Recovery codes from a just-finished setup, kept while the person chooses their own password, then shown once.
  const [held, setHeld] = useState<string[] | undefined>();
  const [busy, go] = useTransition();

  const after = (n: Step) => {
    if (n.step === "newpw" && n.recoveryCodes) setHeld(n.recoveryCodes);
    if (n.step === "done" && !n.recoveryCodes && held) { n = { ...n, recoveryCodes: held }; setHeld(undefined); }
    if (n.step === "setup") setEnrolling(true);
    if (n.step === "done" || n.step === "pw") setEnrolling(false);
    setS(n); setC(""); setP(""); setLocal({});
    foc(n.step === "pw" ? (n.e1 ? "e" : "p") : n.step === "rec" ? "rc" : n.step === "newpw" ? "np" : "c");
  };
  const ee = local.ee ?? (s.step === "pw" ? s.e1 : undefined);
  const ep = local.ep ?? (s.step === "pw" ? s.e2 : undefined);
  const e3 = local.ec ?? ("e3" in s ? s.e3 : undefined);

  const signIn = (ev: React.FormEvent) => {
    ev.preventDefault();
    const a = okLogin(e) ? "" : "Enter your work email or username.", b = p ? "" : "Enter your password.";
    if (a || b) { setLocal({ ee: a || undefined, ep: b || undefined }); foc(a ? "e" : "p"); return; }
    go(async () => after(await submitPassword(e, p)));
  };
  const verify = (ev: React.FormEvent) => {
    ev.preventDefault();
    if (c.length !== 6) { setLocal({ ec: "Enter all 6 digits from your app." }); foc("c"); return; }
    go(async () => after(await submitCode(c, enrolling)));
  };
  const forgot = () => {
    if (!okMail(e)) { setLocal({ ee: "Enter your email first, like name@business.com." }); foc("e"); return; }
    go(async () => { await forgotPassword(e); setS({ step: "sent", email: e.trim() }); });
  };
  const codeField = (label = "Code") => (
    <div className="field"><label htmlFor="c">{label}</label>
      <CodeInput id="c" value={c} onChange={(d) => { setC(d); setLocal({}); }} aria-invalid={!!e3} aria-describedby={e3 ? "cx" : undefined} />
      {e3 && <p className="ferr" id="cx" role="alert">{e3}</p>}</div>
  );

  return (
    <AuthFrame title={sales ? "LISTEN. CALL. CLOSE." : "Welcome back."} lede={sales ? "Your leads, calls and follow-ups, in one place." : "Pick up where your team left off."}>
      {s.step === "pw" && (
        <form noValidate onSubmit={signIn} aria-busy={busy}>
          <h2 className="h1">{sales ? "Sign in to Sales" : "Sign in"}</h2>
          {reset && <p className="small" role="status">Your password is changed. Sign in with the new one.</p>}
          <div className="field"><label htmlFor="e">Work email or username</label>
            <input id="e" className="input" value={e} onChange={(x) => { setE(x.target.value); setLocal({ ...local, ee: undefined }); if (s.step === "pw" && s.e1) setS({ step: "pw", e2: s.e2 }); }} aria-invalid={!!ee} aria-describedby={ee ? "ex" : undefined} type="text" inputMode="email" autoCapitalize="none" autoComplete="username" spellCheck={false} maxLength={320} />
            {ee && <p className="ferr" id="ex" role="alert">{ee}</p>}</div>
          <div className="field"><label htmlFor="p">Password</label>
            <PasswordInput id="p" className="input" value={p} onChange={(x) => { setP(x.target.value); setLocal({ ...local, ep: undefined }); if (s.step === "pw" && s.e2) setS({ step: "pw", e1: s.e1 }); }} aria-invalid={!!ep} aria-describedby={ep ? "px" : undefined} autoComplete="current-password" maxLength={1024} />
            {ep && <p className="ferr" id="px" role="alert">{ep}</p>}</div>
          <button className="btn lime wide" type="submit" disabled={busy}>Sign in</button>
          <button className="btn quiet" type="button" onClick={forgot} disabled={busy}>Reset my password</button>
          {sales ? <span className="small">No account? Ask your business owner to invite you.</span> : <span className="small">New here? <Link href="/sign-up">Create an account</Link></span>}
        </form>
      )}
      {s.step === "code" && (
        <form noValidate onSubmit={verify} aria-busy={busy}>
          <h2 className="h1">Enter your 6-digit code</h2>
          <p className="muted">From your authenticator app.</p>
          {codeField()}
          <button className="btn lime wide" type="submit" disabled={busy}>Verify code</button>
          {!enrolling && <button className="btn quiet" type="button" onClick={() => { setS({ step: "rec" }); setRec(""); foc("rc"); }}>Use a recovery code</button>}
          <button className="btn quiet" type="button" onClick={() => setS({ step: "pw" })}>Change email</button>
        </form>
      )}
      {s.step === "setup" && (
        <form noValidate onSubmit={verify} aria-busy={busy}>
          <h2 className="h1">Set up your sign-in code</h2>
          <p className="muted">Your account needs a second step. Scan this with an authenticator app, then enter the 6-digit code it shows.</p>
          <div className="panel pad" style={{ display: "grid", placeItems: "center", padding: 16 }}><div style={{ width: 176, height: 176 }} role="img" aria-label="QR code for your authenticator app" dangerouslySetInnerHTML={{ __html: s.qr }} /></div>
          <p className="small muted">Can’t scan? Enter this key instead: <b className="num" style={{ wordBreak: "break-all" }}>{s.secret.match(/.{1,4}/g)?.join(" ")}</b></p>
          {codeField()}
          <button className="btn lime wide" type="submit" disabled={busy}>Turn on sign-in codes</button>
        </form>
      )}
      {s.step === "rec" && (
        <form noValidate onSubmit={(ev) => { ev.preventDefault(); go(async () => after(await submitRecovery(rec))); }} aria-busy={busy}>
          <h2 className="h1">Use a recovery code</h2>
          <p className="muted">One of the 8 codes you saved when you set up sign-in. Each works once.</p>
          <div className="field"><label htmlFor="rc">Recovery code</label>
            <input id="rc" className="input num" autoComplete="off" spellCheck={false} placeholder="xxxx-xxxx…" aria-invalid={!!e3} aria-describedby={e3 ? "rx" : undefined} value={rec} onChange={(x) => { setRec(x.target.value); setLocal({}); }} />
            {e3 && <p className="ferr" id="rx" role="alert">{e3}</p>}</div>
          <button className="btn lime wide" type="submit" disabled={busy}>Verify recovery code</button>
          <button className="btn quiet" type="button" onClick={() => { setS({ step: "code" }); foc("c"); }}>Use my authenticator app</button>
        </form>
      )}
      {s.step === "newpw" && <ChooseOwnPassword error={s.e4} busy={busy} onSubmit={(pw) => go(async () => after(await submitNewPassword(pw)))} />}
      {s.step === "lock" && (
        <div className="box">
          <h2 className="h1">Sign-in is paused for 15 minutes</h2>
          <p>There were 3 codes that didn’t match, so the account is protected for now. It opens again at {s.lockT}, or you can use a recovery code.</p>
          <button className="btn lime wide" type="button" onClick={() => setS({ step: "pw", e2: "Sign in again, then choose Use a recovery code." })}>Use a recovery code</button>
        </div>
      )}
      {s.step === "sent" && (
        <div className="box">
          <h2 className="h1">Check your email</h2>
          <p>If {s.email} has an account, a reset link is on its way. It works for 30 minutes.</p>
          <button className="btn lime wide" type="button" onClick={() => { setS({ step: "pw" }); foc("e"); }}>Return to sign in</button>
        </div>
      )}
      {s.step === "done" && (
        <div className="box">
          <h2 className="h1">You’re in</h2>
          <p className="muted">{s.last}</p>
          {s.recoveryCodes && (
            <div className="panel pad stack" style={{ gap: 10 }}>
              <span className="eyebrow">Save your recovery codes</span>
              <p className="small">If you lose your phone, each of these lets you sign in once. They won’t be shown again.</p>
              <ul className="num" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, margin: 0, padding: 0, listStyle: "none" }}>{s.recoveryCodes.map((x) => <li key={x}>{x}</li>)}</ul>
              <button className="btn ghost sm" type="button" onClick={() => navigator.clipboard?.writeText(s.recoveryCodes!.join("\n"))}>Copy codes</button>
            </div>
          )}
          {sales ? <Link className="btn lime wide" href="/sales">Open Sales</Link> : <Link className="btn lime wide" href="/app">Open dashboard</Link>}
        </div>
      )}
    </AuthFrame>
  );
}
