/**
 * The unsubscribe button for a newsletter reader (client). The server action records it; this only asks once.
 */
"use client";
import { useState, useTransition } from "react";
import { AuthFrame } from "@/components/business/AuthFrame";
import { unsubscribe } from "./actions";

/** Auth layout: one primary action. */
export function Unsubscribe({ token }: { token: string }) {
  const [done, setDone] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, go] = useTransition();
  return (
    <AuthFrame title="Stop these emails." lede="Unsubscribe from newsletters sent through Prove and Launch.">
      {!done ? (
        <div aria-busy={busy}>
          <h2 className="h1">Unsubscribe</h2>
          <p className="muted">Your address goes on our opt-out list, so businesses that send through Prove and Launch won’t email it again.</p>
          {err && <p className="ferr" role="alert">{err}</p>}
          <button className="btn lime wide" type="button" disabled={busy}
            onClick={() => go(async () => { const r = await unsubscribe(token); if (r.ok) setDone(true); else setErr(r.error); })}>{busy ? "Unsubscribing…" : "Unsubscribe me"}</button>
          <p className="tiny muted">To stop calls and texts too, or to ask for your data to be deleted, use the <a href="/opt-out">opt-out page</a>.</p>
        </div>
      ) : (
        <div className="box" role="status"><h2 className="h1">You’re unsubscribed</h2>
          <p className="muted">Businesses that send through us won’t email this address again. An email already on its way may still arrive.</p></div>
      )}
    </AuthFrame>
  );
}
