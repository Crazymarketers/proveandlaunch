"use client";
import Link from "next/link";
import { useState, useTransition } from "react";
import { ChooseOwnPassword } from "../ChooseOwnPassword";
import { submitCode, submitNewPassword, submitPassword, submitRecovery, type Step } from "./actions";
import { PasswordInput } from "@/components/ui/PasswordInput";

/** Design: flow-sa-01-staffsignin. Setup and recovery-code steps are added in the same style. */
export function StaffSignIn({ domain }: { domain: string }) {
  const [s, setS] = useState<Step>({ step: "pw" });
  const [em, setEm] = useState("");
  const [pw, setPw] = useState("");
  const [code, setCode] = useState("");
  const [rec, setRec] = useState("");
  const [blurErr, setBlurErr] = useState("");
  const [busy, start] = useTransition();
  const [enrolling, setEnrolling] = useState(false);
  // Recovery codes from a just-finished setup, kept while the person chooses their own password, then shown once.
  const [held, setHeld] = useState<string[] | undefined>();
  const re = new RegExp(`^[^\\s@]+@${domain.replace(/\./g, "\\.")}$`, "i");

  const go = (p: Promise<Step>, focus?: string) => start(async () => {
    let n = await p;
    if (n.step === "newpw" && n.recoveryCodes) setHeld(n.recoveryCodes);
    if (n.step === "done" && !n.recoveryCodes && held) { n = { ...n, recoveryCodes: held }; setHeld(undefined); }
    if (n.step === "setup") setEnrolling(true);
    if (n.step === "done" || n.step === "pw") setEnrolling(false);
    setS(n); setCode(""); setPw("");
    setTimeout(() => document.getElementById(focus ?? (n.step === "pw" ? ((n.e1 ? "em" : "pw")) : n.step === "rec" ? "rc" : n.step === "newpw" ? "np" : "cd"))?.focus(), 30);
  });

  const e1 = s.step === "pw" ? (s.e1 ?? blurErr) : "";
  const e2 = s.step === "pw" ? s.e2 ?? "" : "";
  const e3 = "e3" in s ? s.e3 ?? "" : "";

  return (
    <div className="pc" style={{ display: "flex", flexWrap: "wrap", minHeight: "100vh", background: "#F8F7F4" }}><a className="skip" href="#main">Skip to sign-in</a>
      <section style={{ flex: "1 1 420px", background: "#0B0B0A", color: "#F8F7F4", padding: "56px", display: "flex", flexDirection: "column", justifyContent: "space-between", gap: "48px", borderRight: "3px solid #D5F500" }}><span className="wm">CONSOLE</span><div className="stack" style={{ gap: "16px" }}><span className="tag lime" style={{ alignSelf: "flex-start" }}>Platform · internal</span><h1 className="display d-l">Run the platform.</h1></div><span className="tiny" style={{ color: "#A3A399" }}>Every sign-in is logged.</span></section>
      <main id="main" style={{ flex: "1 1 420px", display: "flex", alignItems: "center", justifyContent: "center", padding: "40px 24px" }}><div className="stack" style={{ width: "min(400px, 100%)", gap: "20px" }} aria-busy={busy}>
        {s.step === "pw" && (
          <form className="stack" style={{ gap: 20 }} onSubmit={(e) => { e.preventDefault(); go(submitPassword(em, pw)); }} noValidate>
            <h2 className="h1">Sign in</h2>
            <div className="field"><label htmlFor="em">Work email</label><input id="em" className="input" type="email" name="email" autoComplete="username" spellCheck={false} aria-invalid={!!e1} aria-describedby={e1 ? "x1" : undefined} value={em}
              onChange={(e) => { setEm(e.target.value); setBlurErr(""); if (s.e1) setS({ ...s, e1: undefined }); }}
              onBlur={() => { if (em && !re.test(em.trim())) setBlurErr(`Enter an email like name@${domain}.`); }} />{e1 && <p className="ferr" id="x1" role="alert">{e1}</p>}</div>
            <div className="field"><label htmlFor="pw">Password</label><PasswordInput id="pw" className="input" name="password" autoComplete="current-password" aria-invalid={!!e2} aria-describedby={e2 ? "x2" : undefined} value={pw}
              onChange={(e) => { setPw(e.target.value); if (s.e2) setS({ ...s, e2: undefined }); }} />{e2 && <p className="ferr" id="x2" role="alert">{e2}</p>}</div>
            <button className="btn lime wide" type="submit" disabled={busy}>Sign in</button>
          </form>
        )}
        {s.step === "setup" && (
          <form className="stack" style={{ gap: 20 }} onSubmit={(e) => { e.preventDefault(); go(submitCode(code, true)); }}>
            <h2 className="h1">Set up your sign-in code</h2>
            <p className="muted">Platform staff need a second step. Scan this with an authenticator app, then enter the 6-digit code it shows.</p>
            <div className="panel pad" style={{ display: "grid", placeItems: "center", padding: 16 }}><div style={{ width: 176, height: 176 }} role="img" aria-label="QR code for your authenticator app" dangerouslySetInnerHTML={{ __html: s.qr }} /></div>
            <p className="small muted">Can’t scan? Enter this key instead: <b className="num" style={{ wordBreak: "break-all" }}>{s.secret.match(/.{1,4}/g)?.join(" ")}</b></p>
            <div className="field"><label htmlFor="cd">Code</label><input id="cd" className="input num" style={{ fontSize: "22px", letterSpacing: ".2em" }} inputMode="numeric" autoComplete="one-time-code" maxLength={6} spellCheck={false} aria-invalid={!!e3} aria-describedby={e3 ? "x3" : undefined} value={code} onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, ""))} />{e3 && <p className="ferr" id="x3" role="alert">{e3}</p>}</div>
            <button className="btn lime wide" type="submit" disabled={busy}>Turn on sign-in codes</button>
          </form>
        )}
        {s.step === "code" && (
          <form className="stack" style={{ gap: 20 }} onSubmit={(e) => { e.preventDefault(); go(submitCode(code, enrolling)); }}>
            <h2 className="h1">Enter your 6-digit code</h2><p className="muted">Open your authenticator app for {em}.</p>
            <div className="field"><label htmlFor="cd">Code</label><input id="cd" className="input num" style={{ fontSize: "22px", letterSpacing: ".2em" }} inputMode="numeric" autoComplete="one-time-code" maxLength={6} spellCheck={false} aria-invalid={!!e3} aria-describedby={e3 ? "x3" : undefined} value={code} onChange={(e) => { setCode(e.target.value.replace(/[^0-9]/g, "")); if (s.e3) setS({ ...s, e3: undefined }); }} />{e3 && <p className="ferr" id="x3" role="alert">{e3}</p>}</div>
            <button className="btn lime wide" type="submit" disabled={busy}>Verify code</button>
            <div className="row between">{!enrolling && <button className="btn quiet" type="button" onClick={() => { setS({ step: "rec" }); setRec(""); setTimeout(() => document.getElementById("rc")?.focus(), 30); }}>Use a recovery code</button>}<button className="btn quiet" type="button" onClick={() => setS({ step: "pw" })}>Change email</button></div>
          </form>
        )}
        {s.step === "rec" && (
          <form className="stack" style={{ gap: 20 }} onSubmit={(e) => { e.preventDefault(); go(submitRecovery(rec)); }}>
            <h2 className="h1">Use a recovery code</h2><p className="muted">One of the 8 codes you saved when you set up sign-in. Each works once.</p>
            <div className="field"><label htmlFor="rc">Recovery code</label><input id="rc" className="input num" autoComplete="off" spellCheck={false} placeholder="xxxx-xxxx…" aria-invalid={!!e3} aria-describedby={e3 ? "x4" : undefined} value={rec} onChange={(e) => { setRec(e.target.value); if (s.e3) setS({ ...s, e3: undefined }); }} />{e3 && <p className="ferr" id="x4" role="alert">{e3}</p>}</div>
            <button className="btn lime wide" type="submit" disabled={busy}>Verify recovery code</button>
            <button className="btn quiet" type="button" onClick={() => { setS({ step: "code" }); setTimeout(() => document.getElementById("cd")?.focus(), 30); }}>Use my authenticator app</button>
          </form>
        )}
        {s.step === "newpw" && <ChooseOwnPassword error={s.e4} busy={busy} onSubmit={(p) => go(submitNewPassword(p))} />}
        {s.step === "lock" && (<><h2 className="h1">Sign-in is paused for 15 minutes</h2><p>There were 3 codes that didn’t match, so the account is protected for now. It opens again at {s.lockT}, or you can use a recovery code.</p><button className="btn lime wide" type="button" onClick={() => setS({ step: "pw", e2: "Sign in again, then choose Use a recovery code." })}>Use a recovery code</button></>)}
        {s.step === "done" && (
          <>
            <h2 className="h1">You’re in</h2><p className="muted">{s.last}</p>
            {s.recoveryCodes && (
              <div className="panel pad stack" style={{ gap: 10 }}>
                <span className="eyebrow">Save your recovery codes</span>
                <p className="small">If you lose your phone, each of these lets you sign in once. They won’t be shown again.</p>
                <ul className="num" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, margin: 0, padding: 0, listStyle: "none" }}>{s.recoveryCodes.map((c) => <li key={c}>{c}</li>)}</ul>
                <button className="btn ghost sm" type="button" onClick={() => navigator.clipboard?.writeText(s.recoveryCodes!.join("\n"))}>Copy codes</button>
              </div>
            )}
            <Link className="btn lime wide" href="/console">Open the console</Link>
          </>
        )}
      </div></main>
    </div>
  );
}
