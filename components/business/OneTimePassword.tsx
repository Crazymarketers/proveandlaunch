/**
 * Shows a temporary password once, right after it was made (a new login, or an access reset for someone with no email).
 * It is never stored in clear or shown again, so the person who made it copies it and hands it over themselves.
 */
"use client";
import { useState } from "react";

/** Shows a temporary password once, with a copy button, and never again. */
export function OneTimePassword({ login, password, onDone, doneLabel = "Done" }: { login?: string; password: string; onDone: () => void; doneLabel?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard?.writeText(login ? `Sign in with: ${login}\nTemporary password: ${password}` : password); setCopied(true); } catch { setCopied(false); }
  };
  return (
    <div className="stack" style={{ gap: 16 }}>
      <div className="panel pad stack" style={{ gap: 10 }} role="status">
        <span className="eyebrow">Temporary password · shown once</span>
        {login && <div className="kv"><span>Sign in with</span><b className="num" style={{ wordBreak: "break-all" }}>{login}</b></div>}
        <div className="kv"><span>Temporary password</span><b className="num" style={{ wordBreak: "break-all" }}>{password}</b></div>
        <p className="small">Give this to them yourself, in person or by phone. It works for 7 days, and they choose their own password the first time they sign in. It won’t be shown again.</p>
        <button className="btn ghost sm" type="button" onClick={copy}>{copied ? "Copied" : "Copy sign-in details"}</button>
      </div>
      <div className="row"><button className="btn lime" type="button" onClick={onDone}>{doneLabel}</button></div>
    </div>
  );
}
