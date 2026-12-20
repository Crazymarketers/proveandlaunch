/**
 * First sign-in with a temporary password (a login an owner or ProveAndLaunch made): the person chooses their own.
 * Same look and copy as the reset-link page. Shared by the business and staff sign-in pages.
 */
"use client";
import { useState } from "react";
import { PasswordInput } from "@/components/ui/PasswordInput";

/** The "choose your own password" step after signing in with a temporary password. */
export function ChooseOwnPassword({ error, busy, onSubmit }: { error?: string; busy: boolean; onSubmit: (password: string) => void }) {
  const [p, setP] = useState("");
  const [local, setLocal] = useState("");
  const err = local || error;
  return (
    <form className="stack" style={{ gap: 20 }} noValidate aria-busy={busy} onSubmit={(ev) => {
      ev.preventDefault();
      if (p.length < 12) { setLocal("Use 12 characters or more. A short sentence works well."); document.getElementById("np")?.focus(); return; }
      onSubmit(p); setP("");
    }}>
      <h2 className="h1">Choose your own password</h2>
      <p className="muted">You signed in with a temporary password. Pick a new one only you know before you go on.</p>
      <div className="field"><label htmlFor="np">New password</label>
        <PasswordInput id="np" className="input" value={p} maxLength={256} autoComplete="new-password" aria-invalid={!!err} aria-describedby={err ? "npx" : "nph"}
          onChange={(x) => { setP(x.target.value); setLocal(""); }} />
        {err && <p className="ferr" id="npx" role="alert">{err}</p>}</div>
      <span className="small muted" id="nph">At least 12 characters, and not the temporary one.</span>
      <button className="btn lime wide" type="submit" disabled={busy}>Save new password</button>
    </form>
  );
}
