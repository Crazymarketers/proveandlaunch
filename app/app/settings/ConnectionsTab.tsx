/**
 * Company settings → Connections. The owner connects the business's own email sequence account with its API key.
 * This is the one place a business sees the service's name, because they're entering their own key for it.
 * The key is sent once, checked, stored encrypted on the server and never shown again; only its last four characters are.
 */
"use client";
import { useState, type FormEvent } from "react";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import * as A from "../actions";
import { cleanPartnerKey, MAX_PARTNER_KEY, partnerKeyProblem } from "@/shared/security/partner-key";

/**
 * One email-sequence account as the Connections tab shows it. Provider names appear here because this is the
 * business's own account, which they chose by name.
 */
export type ConnectionView = { providerKey: string; providerName: string; connected: boolean; label: string; status: "active" | "needs_reconnect" | "disconnected" | "none";
  liveUpdates: boolean; lastEvent: string | null; switchedOn: boolean; lentPlatformAccount: boolean };

/**
 * Settings → Connections: the business's connected accounts (sequences, calendars, company mail), with connect and
 * disconnect.
 */
export function ConnectionsTab({ connections }: { connections: ConnectionView[] | null }) {
  if (connections === null) {
    return <section className="panel pad" style={{ maxWidth: 720 }}><p className="ferr" role="alert" style={{ margin: 0 }}>We couldn’t load your connections. Nothing was changed. Reload the page to try again.</p></section>;
  }
  if (!connections.length) {
    return <section className="panel empty" style={{ maxWidth: 720 }}><h2 className="h2">Nothing to connect yet</h2><span className="small">Email sequence accounts appear here once Prove and Launch switches them on.</span></section>;
  }
  return <div className="stack" style={{ gap: 20, maxWidth: 720 }}>{connections.map((c) => <Sequencer key={c.providerKey} c={c} />)}</div>;
}

function Sequencer({ c }: { c: ConnectionView }) {
  const { run, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const [key, setKey] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState(!c.connected);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    // Spaces and line breaks a copy adds are dropped; keys up to 16,384 characters fit (the server checks the same rule).
    const k = cleanPartnerKey(key);
    if (!k) { setErr("Paste the API key first."); return; }
    const problem = partnerKeyProblem(k);
    if (problem) { setErr(problem); return; }
    await run(A.connectSequencer({ providerKey: c.providerKey, apiKey: k }), { onOk: () => { setKey(""); setOpen(false); }, onFail: (r) => setErr(r.error) });
  }
  const disconnect = () => ask({ title: `Disconnect ${c.providerName}?`, danger: true, verb: "Disconnect",
    description: "Your team can’t add leads to sequences until you connect again. Sequences already running keep sending from your account there. The key is deleted here; delete the webhook in your account too." },
    () => run(A.disconnectSequencer({ providerKey: c.providerKey })));

  const state = c.status === "needs_reconnect" ? <span className="tag alert">Needs reconnecting</span>
    : c.connected ? <span className="tag ok">Connected</span> : <span className="tag">Not connected</span>;
  return (
    <section className="panel" aria-labelledby={`cn-${c.providerKey}`}>
      <div className="panel-h" style={{ flexWrap: "wrap", gap: 8 }}>
        <div className="stack s4"><h2 className="h2" id={`cn-${c.providerKey}`}>Email sequences · {c.providerName}</h2>
          <span className="small muted">Your own account. Your team adds leads and lists to its sequences, and every send, open, click and reply shows on the lead.</span></div>
        {state}
      </div>
      <div className="list">
        {c.connected && (
          <>
            <div className="li"><span className="grow"><b>API key</b><small>{c.label || "Saved"} · stored encrypted, never shown again</small></span></div>
            <div className="li"><span className="grow"><b>Activity updates</b><small>{c.liveUpdates ? `Live${c.lastEvent ? ` · last update ${c.lastEvent}` : ""}` : "Checked every 15 minutes (live updates aren’t reaching us)"}</small></span></div>
          </>
        )}
        {!c.connected && c.lentPlatformAccount && <div className="li"><span className="grow"><b>Using Prove and Launch’s account for now</b><small>Connect your own to send from your own mailboxes and limits.</small></span></div>}
        {!c.switchedOn && <div className="li"><span className="grow"><b>Not available yet</b><small>Prove and Launch hasn’t switched this on. You can save your key now and it starts working when it is.</small></span></div>}
      </div>
      <div className="pad stack" style={{ gap: 12 }}>
        {c.status === "needs_reconnect" && <p className="notice alert" role="note" style={{ margin: 0 }}>Your key stopped working (it may have been changed or deleted). Paste a new one to reconnect.</p>}
        {open ? (
          <form className="stack" style={{ gap: 12 }} onSubmit={submit} noValidate>
            <div className="field">
              <label htmlFor={`k-${c.providerKey}`}>API key</label>
              <input id={`k-${c.providerKey}`} className={"input" + (err ? " err" : "")} type="password" name={`api-key-${c.providerKey}`} autoComplete="one-time-code" data-1p-ignore="true" data-lpignore="true" data-bwignore="true" data-form-type="other" spellCheck={false} value={key} maxLength={MAX_PARTNER_KEY * 4}
                onChange={(e) => { setKey(e.target.value); if (err) setErr(null); }} aria-invalid={!!err} aria-describedby={`k-${c.providerKey}-h${err ? ` k-${c.providerKey}-e` : ""}`} />
              {err && <p className="ferr" id={`k-${c.providerKey}-e`} role="alert">{err}</p>}
              <span className="small muted" id={`k-${c.providerKey}-h`}>Create an API key in your {c.providerName} account settings and paste it here. We check it before saving anything.</span>
            </div>
            <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <button type="submit" className="btn lime" disabled={pending} aria-busy={pending}>{pending ? "Checking the key…" : c.connected || c.status === "needs_reconnect" ? "Save new key" : "Connect"}</button>
              {c.connected && <button type="button" className="btn ghost" onClick={() => { setOpen(false); setKey(""); setErr(null); }}>Cancel</button>}
            </div>
          </form>
        ) : (
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="btn ghost" onClick={() => setOpen(true)}>Replace key</button>
            <button type="button" className="btn danger" disabled={pending} onClick={disconnect}>Disconnect</button>
          </div>
        )}
        <p className="small muted" style={{ margin: 0 }}>Before you start: set up SPF, DKIM and DMARC for each sending domain, warm up new mailboxes, and keep an unsubscribe link in every sequence. Sequences without one can’t be started from here.</p>
      </div>
      {dialog}
    </section>
  );
}
