"use client";
/**
 * Page `/invite/[token]`, the form part. Someone invited to a business chooses their name and password here. The
 * invitation token is checked on the server (actions.ts); this only collects the fields and shows the errors.
 */
import Link from "next/link";
import { useState, useTransition } from "react";
import { AuthFrame } from "@/components/business/AuthFrame";
import { join } from "./actions";
import { PasswordInput } from "@/components/ui/PasswordInput";

const foc = (id: string) => setTimeout(() => document.getElementById(id)?.focus(), 30);

/** The accept-invitation form: name and password, then into the business. */
export function Join({ token, business, email, name, owner }: { token: string; business: string; email: string; name: string; owner: boolean }) {
  const [n, setN] = useState(name); const [p, setP] = useState("");
  const [err, setErr] = useState<{ en?: string; ep?: string; top?: string }>({});
  const [done, setDone] = useState(false);
  const [busy, go] = useTransition();
  const submit = (ev: React.FormEvent) => {
    ev.preventDefault();
    const en = n.trim() ? "" : "Enter your full name.", ep = p.length >= 12 ? "" : "Use 12 characters or more. A short sentence works well.";
    if (en || ep) { setErr({ en, ep }); foc(en ? "n" : "p"); return; }
    go(async () => {
      const r = await join(token, n, p);
      if (r.ok) { setDone(true); return; }
      setP("");
      setErr({ en: r.en, ep: r.ep, top: r.gone ? "This invite no longer works. Ask for a new one." : r.taken ? "This email already has a Prove and Launch account. Sign in instead." : undefined });
      foc(r.en ? "n" : "p");
    });
  };
  return (
    <AuthFrame title="Join your team." lede={`You’re invited to ${business} on Prove and Launch.`}>
      {done ? (
        <div className="box">
          <h2 className="h1">You’re on the team</h2>
          <p>{owner ? "Sign in next. As the owner you’ll turn on two-step sign-in first." : `Sign in with ${email} and your new password.`}</p>
          <Link className="btn lime wide" href="/sign-in">Sign in</Link>
        </div>
      ) : (
        <form noValidate onSubmit={submit} aria-busy={busy}>
          <h2 className="h1">Join {business}</h2>
          {err.top && <p className="ferr" role="alert">{err.top}</p>}
          <div className="kv"><span>Work email</span><b>{email}</b></div>
          <div className="field"><label htmlFor="n">Full name</label>
            <input id="n" className="input" value={n} maxLength={200} onChange={(x) => { setN(x.target.value); setErr({ ...err, en: "" }); }} aria-invalid={!!err.en} aria-describedby={err.en ? "nx" : undefined} autoComplete="name" />
            {err.en && <p className="ferr" id="nx" role="alert">{err.en}</p>}</div>
          <div className="field"><label htmlFor="p">Choose a password</label>
            <PasswordInput id="p" className="input" value={p} maxLength={256} onChange={(x) => { setP(x.target.value); setErr({ ...err, ep: "" }); }} aria-invalid={!!err.ep} aria-describedby={err.ep ? "px" : "ph"} autoComplete="new-password" />
            {err.ep && <p className="ferr" id="px" role="alert">{err.ep}</p>}</div>
          <span className="small muted" id="ph">At least 12 characters.</span>
          <button className="btn lime wide" type="submit" disabled={busy}>Join {business}</button>
        </form>
      )}
    </AuthFrame>
  );
}
