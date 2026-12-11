"use client";
/**
 * Page `/reset/[token]`, the form part: choose a new password after following a reset email. The link is checked on
 * the server; this form only collects the password.
 */
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { AuthFrame } from "@/components/business/AuthFrame";
import { setNewPassword } from "./actions";
import { PasswordInput } from "@/components/ui/PasswordInput";

/** The set-a-new-password form reached from a reset email. */
export function NewPassword({ token, email }: { token: string; email: string }) {
  const [p, setP] = useState(""); const [err, setErr] = useState("");
  const [busy, go] = useTransition();
  const router = useRouter();
  const submit = (ev: React.FormEvent) => {
    ev.preventDefault();
    if (p.length < 12) { setErr("Use 12 characters or more. A short sentence works well."); document.getElementById("p")?.focus(); return; }
    go(async () => {
      const r = await setNewPassword(token, p);
      if (r.ok) router.replace("/sign-in?reset=1");
      else { setErr(r.error); setP(""); document.getElementById("p")?.focus(); }
    });
  };
  return (
    <AuthFrame title="Welcome back." lede="Pick up where your team left off.">
      <form noValidate onSubmit={submit} aria-busy={busy}>
        <h2 className="h1">Choose a new password</h2>
        <p className="muted">For {email}. You’ll be signed out everywhere else.</p>
        <div className="field"><label htmlFor="p">New password</label>
          <PasswordInput id="p" className="input" value={p} maxLength={256} onChange={(x) => { setP(x.target.value); setErr(""); }} aria-invalid={!!err} aria-describedby={err ? "px" : "ph"} autoComplete="new-password" />
          {err && <p className="ferr" id="px" role="alert">{err}</p>}</div>
        <span className="small muted" id="ph">At least 12 characters.</span>
        <button className="btn lime wide" type="submit" disabled={busy}>Save new password</button>
      </form>
    </AuthFrame>
  );
}
