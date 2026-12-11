"use client";
/**
 * "Your phone line" card (client): connect your own RingCentral, choose the number that rings, disconnect.
 */

import { useRun } from "@/components/console/useRun";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { disconnectPhone, setRingFrom } from "../phone-actions";

type Line = { connected: false; available: boolean } | { connected: true; available: boolean; status: string; accountLabel: string; ringFrom: string | null;
  ringOptions: string[]; listening: boolean; setupError: string | null };

const pretty = (n: string) => (/^\+1\d{10}$/.test(n) ? `+1 ${n.slice(2, 5)} ${n.slice(5, 8)} ${n.slice(8)}` : n);

/** Connect, check and disconnect the rep's own RingCentral. Five states: unavailable, not connected, needs reconnect, set-up problem, ready. */
export function PhoneLineCard({ line, providerKey, error, justConnected, setupPending }: { line: Line; providerKey: string; error: string | null; justConnected: boolean; setupPending: boolean }) {
  const { run, fire, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const connectHref = `/api/oauth/${encodeURIComponent(providerKey)}/start?returnTo=${encodeURIComponent("/sales/settings")}`;
  const disconnect = () => ask({ title: "Disconnect your RingCentral?", danger: true, verb: "Disconnect RingCentral",
    description: "Click-to-call stops, and calls you make in RingCentral stop showing on your leads. Calls already on your leads stay. You can connect again at any time." },
    () => run(disconnectPhone()));

  return (
    <section className="card" aria-labelledby="c-phone">
      <div className="row between" style={{ gap: 12, flexWrap: "wrap" }}>
        <h2 id="c-phone">Phone line</h2>
        {line.connected && line.status === "active" && line.listening && <span className="tag lime">Connected</span>}
        {line.connected && line.status === "needs_reconnect" && <span className="tag alert">Sign in again</span>}
      </div>
      {error && <div className="notice alert" role="alert">{error}</div>}
      {justConnected && !error && !setupPending && <div className="notice lime" role="status">RingCentral is connected. Calls you make there now show up on your leads.</div>}

      {!line.connected && !line.available && (
        <p className="small muted" style={{ margin: 0 }}>Calling through RingCentral isn’t switched on for Prove and Launch yet. Log your calls on each lead for now.</p>
      )}
      {!line.connected && line.available && (
        <>
          <p className="small" style={{ margin: 0 }}>If your business uses RingCentral, connect your own RingCentral account. Then <b>Call</b> on a lead rings your RingCentral phone or app first and dials the lead when you pick up. Calls you make in RingCentral show up on the right lead by phone number.</p>
          <p className="small muted" style={{ margin: 0 }}>You sign in on RingCentral’s own page. We never see your RingCentral password.</p>
          <a className="btn lime" style={{ alignSelf: "flex-start" }} href={connectHref}>Connect RingCentral</a>
        </>
      )}
      {line.connected && (
        <>
          <div className="row-i"><span className="small muted">Account</span><b className="small">{line.accountLabel || "Your RingCentral"}</b></div>
          {line.status === "needs_reconnect" ? (
            <>
              <div className="notice alert" role="alert">Your RingCentral sign-in has ended, so calls aren’t showing up here. Sign in again to pick up where you left off.</div>
              <a className="btn lime" style={{ alignSelf: "flex-start" }} href={connectHref}>Sign in to RingCentral again</a>
            </>
          ) : (
            <>
              {!line.listening && (
                <div className="notice alert" role="alert">
                  {setupPending || line.setupError
                    ? "We couldn’t finish setting up. Calls you make in RingCentral won’t show up here yet. Disconnect and connect again; if it keeps happening, ask your owner to contact Prove and Launch support."
                    : "We’re finishing setup. Refresh in a minute."}
                </div>
              )}
              <div className="field">
                <label htmlFor="ring-from">Ring this number first</label>
                {line.ringOptions.length ? (
                  <select id="ring-from" className="select" value={line.ringFrom ?? ""} disabled={pending} aria-describedby="ring-from-h"
                    onChange={(e) => fire(setRingFrom({ number: e.target.value }))}>
                    {!line.ringFrom && <option value="" disabled>Pick a number</option>}
                    {line.ringOptions.map((n) => <option key={n} value={n}>{pretty(n)}</option>)}
                  </select>
                ) : <p className="small" style={{ margin: 0 }}>We didn’t find a direct number on your RingCentral account. Ask your RingCentral admin to give you one, then disconnect and connect again.</p>}
                <span className="small muted" id="ring-from-h">When you press Call on a lead, RingCentral rings this number (your desk phone or the RingCentral app) first.</span>
              </div>
            </>
          )}
          <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start" }} onClick={disconnect} disabled={pending}>Disconnect RingCentral</button>
        </>
      )}
      {dialog}
    </section>
  );
}
