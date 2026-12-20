/**
 * 8. Next steps. One primary action (Set a desired outcome); the rest are secondary. Every button's action is checked
 * again on the server, so a hidden or disabled button is never the only guard.
 */
"use client";
import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { approveAdCopy, runFollowUp, sendBuyerProfile } from "../actions";

/**
 * Section 8 of the results page: one primary action (set a desired outcome), the rest secondary, each shown only
 * when the person may use it.
 */
export function NextSteps({ experimentId, base, can, buyer, adModel, winner, goalHref }: {
  experimentId: string; base: string;
  can: { followUp: boolean; outcome: boolean; sendToSales: boolean; approveAdCopy: boolean };
  buyer: { sendable: boolean; sent: boolean; reason: string | null };
  adModel: boolean; winner: string | null; goalHref: string;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const act = (fn: () => Promise<{ ok: true; message: string; data?: unknown } | { ok: false; error: string }>, then?: (d: unknown) => void) => start(async () => {
    const r = await fn();
    setMsg(r.ok ? { ok: true, text: r.message } : { ok: false, text: r.error });
    if (r.ok) { then?.(r.data); router.refresh(); }
  });
  return (
    <section className="panel" aria-labelledby="next-h">
      <div className="panel-h"><h2 className="h2" id="next-h">Next steps</h2></div>
      <div className="pad stack">
        <div className="row" style={{ gap: 8 }}>
          {can.outcome && <Link className="btn lime" href={goalHref}>Set a desired outcome</Link>}
          {can.followUp && <button type="button" className="btn" disabled={pending} onClick={() => act(() => runFollowUp(experimentId), (d) => router.push(`/marketing/experiments/${(d as { experimentId: string }).experimentId}`))}>Run a follow-up</button>}
          {can.sendToSales && (
            <button type="button" className="btn" disabled={pending || !buyer.sendable} aria-describedby={!buyer.sendable ? "buyer-why" : undefined} onClick={() => act(() => sendBuyerProfile(experimentId))}>
              {buyer.sent ? "Buyer profile sent" : "Send buyer profile to sales"}
            </button>
          )}
          {adModel && can.approveAdCopy && winner && <button type="button" className="btn" disabled={pending} onClick={() => act(() => approveAdCopy(experimentId, winner))}>Approve ad copy</button>}
          <Link className="btn ghost" href={`${base}/print`} target="_blank" rel="noopener">Export PDF<span className="sr-only"> (opens a print view in a new tab)</span></Link>
        </div>
        {!buyer.sendable && buyer.reason && can.sendToSales && <span id="buyer-why" className="small muted">{buyer.reason}</span>}
        {!can.outcome && <span className="small muted">Desired outcomes and follow-ups are run by your marketing team.</span>}
        {msg && <div className={`notice ${msg.ok ? "lime" : "alert"}`} role={msg.ok ? "status" : "alert"}>{msg.text}</div>}
      </div>
    </section>
  );
}
