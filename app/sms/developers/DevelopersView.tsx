/**
 * Developers (client): the person's own SMS sign-in for the HTTP API and SMPP, the owner's list of everyone's
 * sign-ins, the delivery report webhook and any old API key still on. A new SMS password or signing secret is shown
 * once in a dialog with a copy button and never again (only its hash is kept), so the dialog says that plainly.
 * Resetting a password and switching a sign-in off stop the old one at once, so both are confirmed first.
 */
"use client";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm } from "@/components/console/FormDialog";
import type { ApiKeyView, SmsSignin } from "@/products/messaging/messaging";
import { ShownOnce } from "@/components/sms/ShownOnce";
import { revokeApiKey, rotateWebhookSecret, setSmsPassword, setSmsSigninState, setWebhook } from "../actions";

type Person = SmsSignin & { roleName: string };
const day = (d: Date | null) => (d ? new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "Never");

/** Renders the page. `team` is null unless the person is the owner; `webhook` null unless they manage SMS. */
export function DevelopersView({ mine, team, keys, webhook }: { mine: SmsSignin; team: Person[] | null; keys: ApiKeyView[]; webhook: { url: string | null } | null }) {
  const [shown, setShown] = useState<{ title: string; value: string; line: string } | null>(null);
  const [reset, setReset] = useState<Person | null>(null);
  const [change, setChange] = useState<Person | null>(null);
  const [revoke, setRevoke] = useState<ApiKeyView | null>(null);
  const { run } = useRun();
  const setPassword = async (p: Person) => {
    let made: { username: string; password: string } | null = null;
    const err = await run(setSmsPassword({ userId: p.userId }), { onOk: (r) => { made = r.data as { username: string; password: string }; } });
    if (err) return { error: err };
    setReset(null);
    const m = made as { username: string; password: string } | null;
    if (m) setShown({ title: `SMS password for ${p.name}`, value: m.password,
      line: `Username ${m.username}. Give both to ${p.name} privately. We keep only a fingerprint, so the password can’t be shown again.` });
  };
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS</span><h1 className="display d-m">Developers</h1>
        <p className="lede">Send from your own systems over our SMS API or SMPP, with your SMS username and password. {team ? "You set each person’s SMS password." : "Your business owner sets your SMS password."}</p></div></div>

      <section className="panel" aria-labelledby="dv-me">
        <div className="panel-h"><h2 className="h2" id="dv-me">Your SMS sign-in</h2>
          <span className={"tag " + (mine.on ? "ok" : "ghost")}>{mine.username ? (mine.on ? "On" : "Off") : "Not set"}</span></div>
        {mine.username ? <div className="stack s16 pad">
          <p className="small">Username <b className="num">{mine.username}</b> · last used {day(mine.lastUsedAt)}</p>
          <p className="small muted">HTTP API: send <span className="num">Authorization: Basic</span> with your SMS username and password, never in a web address. Add an <span className="num">Idempotency-Key</span> header so a retried request never sends twice, and use <span className="num">POST /v1/messages/estimate</span> to check a send without sending or charging.</p>
          <p className="small muted">SMPP: bind with your SMS username as system_id and your SMS password{mine.addresses.length ? <>, from <span className="num">{mine.addresses.join(", ")}</span></> : ", once your owner adds the addresses you connect from"}.
            {mine.anyAddress ? " The HTTP API takes your sign-in from any address." : mine.addresses.length ? " The HTTP API takes it from the same addresses." : " The HTTP API needs a listed address too."}</p>
          {mine.lockedByPlatform && <p className="small" role="status">Your SMS sign-in is locked by us for now. Contact support to have it checked.</p>}
          <p className="small muted">Every message you send this way counts against your SMS allowance and follows your owner’s rules.</p>
        </div> : <div className="empty"><b className="h2">No SMS password yet</b><span className="small">{team ? "Set your own below, in the team list." : "Ask your business owner to set one for you. It’s shown to them once."}</span></div>}
      </section>

      {team && <section className="panel" aria-labelledby="dv-t">
        <div className="panel-h"><h2 className="h2" id="dv-t">Team SMS sign-ins</h2><span className="small muted">{team.filter((p) => p.on).length} on</span></div>
        <div className="list">{team.map((p) => (
          <div className="li" key={p.userId}><span className="grow"><b className="small">{p.name}</b>
            <small>{p.roleName}{p.username ? <> · <span className="num">{p.username}</span> · last used {day(p.lastUsedAt)}</> : " · no SMS password yet"}</small>
            {p.username && <small>From {p.addresses.length ? <span className="num">{p.addresses.join(", ")}</span> : "no listed address"}{p.anyAddress ? " · HTTP API from any address" : ""}</small>}</span>
            {p.username && <span className={"tag " + (p.lockedByPlatform ? "warn" : p.on ? "ok" : "ghost")}>{p.lockedByPlatform ? "Locked by us" : p.on ? "On" : "Off"}</span>}
            {p.username && <button type="button" className="btn ghost sm" onClick={() => setChange(p)} aria-label={`Change ${p.name}’s SMS sign-in`}>Change</button>}
            <button type="button" className="btn ghost sm" onClick={() => (p.username ? setReset(p) : void setPassword(p))} aria-label={`${p.username ? "Reset" : "Set"} ${p.name}’s SMS password`}>{p.username ? "Reset password" : "Set password"}</button></div>))}
        </div>
        <p className="small muted pad-s">Each person’s sends count against their allowance (Allowances). People without the SMS service on Team can’t have a sign-in.</p>
      </section>}

      {webhook && <Webhook url={webhook.url} onSecret={(value, line) => setShown({ title: "Your signing secret", value, line })} />}

      {keys.length > 0 && <section className="panel" aria-labelledby="dv-k">
        <div className="panel-h"><h2 className="h2" id="dv-k">Old API keys</h2></div>
        <div className="list">{keys.map((k) => (
          <div className="li" key={k.id}><span className="grow"><b className="small">{k.label}</b><small><span className="num">{k.prefix}…</span> · last used {day(k.lastUsedAt)}</small></span>
            <button type="button" className="btn ghost sm" onClick={() => setRevoke(k)} aria-label={`Revoke ${k.label}`}>Revoke</button></div>))}</div>
        <p className="small muted pad-s">API keys are being replaced by SMS sign-ins. Move your systems to an SMS username and password, then revoke these.</p>
      </section>}

      {reset && <FormDialog eyebrow="SMS sign-in" title={`Reset ${reset.name}’s SMS password?`} verb="Reset password" danger onClose={() => setReset(null)} onSubmit={() => setPassword(reset)}>
        <p className="small">The old password stops working at once, so their systems can’t send until they have the new one.</p>
      </FormDialog>}
      {change && <SigninDialog p={change} onClose={() => setChange(null)} submit={(i) => runForm(run, setSmsSigninState(i), () => setChange(null))} />}
      {revoke && <FormDialog eyebrow="API keys" title={`Revoke ${revoke.label}?`} verb="Revoke key" danger onClose={() => setRevoke(null)}
        onSubmit={async () => { const err = await run(revokeApiKey({ keyId: revoke.id })); if (err) return { error: err }; setRevoke(null); }}>
        <p className="small">Requests with <span className="num">{revoke.prefix}…</span> are refused from now on. A revoked key can’t be turned back on.</p>
      </FormDialog>}
      {shown && <ShownOnce {...shown} onClose={() => setShown(null)} />}
    </div>
  );
}

function SigninDialog({ p, onClose, submit }: { p: Person; onClose: () => void; submit: (i: { userId: string; on: boolean; addresses: string[]; anyAddress: boolean }) => ReturnType<typeof runForm> }) {
  const [on, setOn] = useState(p.on);
  const [cidrs, setCidrs] = useState(p.addresses.join(", "));
  const [any, setAny] = useState(p.anyAddress);
  return (
    <FormDialog eyebrow="SMS sign-in" title={p.name} verb="Save sign-in" danger={p.on && !on} onClose={onClose}
      onSubmit={() => submit({ userId: p.userId, on, addresses: cidrs.split(/[\s,]+/).filter(Boolean), anyAddress: any })}>
      <label className="check small" style={{ display: "flex" }}><input type="checkbox" name="on" checked={on} onChange={(e) => setOn(e.target.checked)} /> Sign-in on: {p.name} can send over the SMS API and SMPP</label>
      {p.lockedByPlatform && <p className="small" role="status">We’ve locked this sign-in for now. Switching it on here doesn’t lift that; contact support.</p>}
      <div className="field"><label htmlFor="si-c">May connect from</label>
        <input id="si-c" name="addresses" className="input num" value={cidrs} onChange={(e) => setCidrs(e.target.value)} placeholder="203.0.113.10, 198.51.100.0/24" />
        <small className="muted">Their servers’ addresses, separated by commas. SMPP and the HTTP API refuse every other address.</small></div>
      <label className="check small" style={{ display: "flex" }}><input type="checkbox" name="anyAddress" checked={any} onChange={(e) => setAny(e.target.checked)} /> Let the HTTP API take this sign-in from any address (less safe: anyone who learns the password can send)</label>
    </FormDialog>
  );
}

function Webhook({ url, onSecret }: { url: string | null; onSecret: (secret: string, line: string) => void }) {
  const { run } = useRun();
  const [v, setV] = useState(url ?? "");
  const [rotate, setRotate] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function save(clear: boolean) {
    setError(null); setBusy(true);
    let secret: string | null = null;
    const err = await run(setWebhook({ url: clear ? null : v.trim() || null }), { onOk: (r) => { secret = (r.data as { secret?: string | null })?.secret ?? null; } });
    setBusy(false);
    if (err) return setError(err);
    if (clear) setV("");
    if (secret) onSecret(secret, "Check every report with it: the PL-Signature header holds t=<time>,v1=<HMAC-SHA256 of “t.body”>. It can’t be shown again.");
  }
  return (
    <section className="panel" aria-labelledby="dv-w">
      <div className="panel-h"><h2 className="h2" id="dv-w">Delivery reports</h2>{url && <button type="button" className="btn ghost sm" onClick={() => setRotate(true)}>Make a new secret</button>}</div>
      <div className="stack s16 pad">
        <p className="small muted">We post each message’s delivery report to this address, signed with your secret, and retry for 24 hours.</p>
        <div className="field"><label htmlFor="dv-u">Webhook address</label>
          <input id="dv-u" name="url" className="input num" type="url" inputMode="url" value={v} onChange={(e) => setV(e.target.value)} placeholder="https://example.com/sms/reports" aria-invalid={!!error || undefined} aria-describedby={error ? "dv-ue" : undefined} />
          <small className="muted">A public https address.</small></div>
        {error && <p className="notice alert small" role="alert" id="dv-ue">{error}</p>}
        <div className="row" style={{ gap: 8 }}><button type="button" className="btn ghost" disabled={busy || !v.trim() || v.trim() === url} onClick={() => save(false)}>{busy ? "Saving…" : "Save address"}</button>
          {url && <button type="button" className="btn ghost" disabled={busy} onClick={() => save(true)}>Remove</button>}</div>
      </div>
      {rotate && <FormDialog eyebrow="Delivery reports" title="Make a new signing secret?" verb="Make new secret" danger onClose={() => setRotate(false)}
        onSubmit={async () => { let s: string | null = null; const err = await run(rotateWebhookSecret(), { onOk: (r) => { s = (r.data as { secret?: string })?.secret ?? null; } }); if (err) return { error: err }; setRotate(false); if (s) onSecret(s, "The old secret stopped working just now. Put this one on your server; it can’t be shown again."); }}>
        <p className="small">The old secret stops working at once, so reports fail your check until your server has the new one.</p>
      </FormDialog>}
    </section>
  );
}
