"use client";
/**
 * The research disclaimer consent step (client).
 */

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { acceptDisclaimer } from "@/app/app/research/consent/actions";

/**
 * First-run consent: the full disclaimer, one unticked box, one button. The server decides; this only collects the tick.
 * On the consent pages it goes to `next` once accepted. Inside a screen that holds unsaved work (the new experiment wizard)
 * it is shown in place and calls `onAccepted` instead, so nothing navigates and nothing typed is lost.
 */
export function ConsentStep({ version, checkbox, full, next, onAccepted, title = "Before your first experiment" }:
  { version: number; checkbox: string; full: readonly string[]; next?: string; onAccepted?: () => void; title?: string }) {
  const router = useRouter();
  const [ticked, setTicked] = useState(false);
  const [error, setError] = useState<{ text: string; field?: string } | null>(null);
  const [busy, start] = useTransition();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!ticked) { setError({ text: `Tick “${checkbox}” to continue.`, field: "understood" }); return; }
    start(async () => {
      try {
        const r = await acceptDisclaimer({ version, understood: true });
        if (r.ok) { if (onAccepted) onAccepted(); else router.push(next ?? "/app"); return; }
        setError({ text: r.error, field: r.field });
        if (r.field === "version") router.refresh();
      } catch {
        setError({ text: "That wasn’t saved. Check your connection and try again." });
      }
    });
  }

  return (
    <form className="panel" noValidate onSubmit={submit} aria-busy={busy} aria-labelledby="consent-h">
      <div className="panel-h"><h2 className="h2" id="consent-h">{title}</h2><span className="tag ghost">Version {version}</span></div>
      <div className="pad stack" style={{ gap: 16 }}>
        <div className="stack" style={{ gap: 12 }} id="consent-text">
          {full.map((p) => <p key={p}>{p}</p>)}
        </div>
        <label className="row" style={{ gap: 10, alignItems: "flex-start" }}>
          <input type="checkbox" checked={ticked} onChange={(x) => { setTicked(x.target.checked); setError(null); }}
            aria-invalid={error?.field === "understood"} aria-describedby={error ? "consent-err" : "consent-text"} style={{ marginTop: 3 }} />
          <span>{checkbox}</span>
        </label>
        {error && <p className="ferr" id="consent-err" role="alert">{error.text}</p>}
        <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
          <button className="btn lime" type="submit" disabled={busy}>{busy ? "Saving…" : "Accept and continue"}</button>
          <Link className="small" href="/terms" target="_blank" rel="noopener">Read the Terms of Service</Link>
        </div>
      </div>
    </form>
  );
}
