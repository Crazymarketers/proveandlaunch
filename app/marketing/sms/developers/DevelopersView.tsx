"use client";
/**
 * Developers (client): API keys, the delivery report webhook and SMPP logins. A new key or secret is shown once in a
 * dialog with a copy button and never again (only its hash is kept), so the dialog says that plainly. Revoking a key
 * and rotating the secret stop the old one at once, so both are confirmed first.
 */

import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FIELDS_GRID, FormDialog, type FormError } from "@/components/console/FormDialog";
import type { ApiKeyView } from "@/modules/messaging";
import { createApiKey, revokeApiKey, rotateWebhookSecret, setWebhook } from "../actions";

type Login = { id: string; systemId: string; label: string; tps: number; status: string; lastBindAt: Date | null };
const day = (d: Date | null) => (d ? new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "Never");

/** Renders the page. */
export function DevelopersView({ keys, webhook, logins, tabs }: { keys: ApiKeyView[]; webhook: { url: string | null }; logins: Login[]; tabs: ReactNode }) {
  const [make, setMake] = useState(false);
  const [revoke, setRevoke] = useState<ApiKeyView | null>(null);
  const [shown, setShown] = useState<{ title: string; value: string; line: string } | null>(null);
  const { run } = useRun();
  const active = keys.filter((k) => k.status === "active");
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">Marketing · SMS</span><h1 className="display d-m">Developers</h1>
        <p className="lede">Send from your own systems over our HTTP API or SMPP. Keys and secrets are shown once; keep them on your server.</p></div>
        <div className="ph-r"><button type="button" className="btn lime" onClick={() => setMake(true)}>Make an API key</button></div></div>
      {tabs}

      <section className="panel" aria-labelledby="dv-k">
        <div className="panel-h"><h2 className="h2" id="dv-k">API keys</h2><span className="small muted">{active.length} of 20 in use</span></div>
        {keys.length ? <div className="list">{keys.map((k) => (
          <div className="li" key={k.id}><span className="grow"><b className="small">{k.label}</b>
            <small><span className="num">{k.prefix}…</span> · {k.mode === "test" ? "Test: sends nothing, costs nothing" : "Live"} · {k.tps} a second{k.allowedCidrs.length ? <> · only from <span className="num">{k.allowedCidrs.join(", ")}</span></> : null}</small>
            <small>Made {day(k.createdAt)} · last used {day(k.lastUsedAt)}</small></span>
            {k.status === "active" ? <button type="button" className="btn ghost sm" onClick={() => setRevoke(k)} aria-label={`Revoke ${k.label}`}>Revoke</button> : <span className="tag ghost">Revoked</span>}</div>))}
        </div> : <div className="empty"><b className="h2">No API keys yet</b><span className="small">Make a test key first: it checks your code without sending or charging anything.</span>
          <button type="button" className="btn ghost" onClick={() => setMake(true)}>Make an API key</button></div>}
        <p className="small muted pad-s">Send the key as <span className="num">Authorization: Bearer &lt;key&gt;</span>, never in a web address. Add an <span className="num">Idempotency-Key</span> header so a retried request never sends twice.</p>
      </section>

      <Webhook url={webhook.url} onSecret={(value, line) => setShown({ title: "Your signing secret", value, line })} />

      <section className="panel" aria-labelledby="dv-s">
        <div className="panel-h"><h2 className="h2" id="dv-s">SMPP logins</h2></div>
        {logins.length ? <div className="list">{logins.map((l) => (
          <div className="li" key={l.id}><span className="grow"><b className="num small">{l.systemId}</b><small>{l.label} · {l.tps} a second · last connected {day(l.lastBindAt)}</small></span>
            <span className={"tag " + (l.status === "active" ? "ok" : "ghost")}>{l.status === "active" ? "Active" : "Off"}</span></div>))}
        </div> : <div className="empty"><b className="h2">No SMPP logins</b><span className="small">For high volumes from your own SMPP client. Ask us through support; we set it up with the addresses you’ll connect from.</span></div>}
      </section>

      {make && <MakeKey onClose={() => setMake(false)} onMade={(key, label) => { setMake(false); setShown({ title: `Your key for ${label}`, value: key, line: "Copy it now and keep it on your server. We keep only a fingerprint, so it can’t be shown again." }); }} />}
      {revoke && <FormDialog eyebrow="API keys" title={`Revoke ${revoke.label}?`} verb="Revoke key" danger onClose={() => setRevoke(null)}
        onSubmit={async () => { const err = await run(revokeApiKey({ keyId: revoke.id })); if (err) return { error: err }; setRevoke(null); }}>
        <p className="small">Requests with <span className="num">{revoke.prefix}…</span> are refused from now on. A revoked key can’t be turned back on.</p>
      </FormDialog>}
      {shown && <Shown {...shown} onClose={() => setShown(null)} />}
    </div>
  );
}

function MakeKey({ onClose, onMade }: { onClose: () => void; onMade: (key: string, label: string) => void }) {
  const { run } = useRun();
  const [f, setF] = useState({ label: "", mode: "test", cidrs: "" });
  const go = async (): Promise<FormError> => {
    if (!f.label.trim()) return { error: "Give the key a name, like the app that will use it.", field: "label" };
    let key = "", field: string | undefined;
    const allowedCidrs = f.cidrs.split(/[\s,]+/).filter(Boolean);
    const err = await run(createApiKey({ label: f.label.trim(), mode: f.mode, allowedCidrs }), { onOk: (r) => { key = String((r.data as { key?: string })?.key ?? ""); }, onFail: (r) => { field = r.field; } });
    if (err) return { error: err, field };
    if (key) onMade(key, f.label.trim());
  };
  return (
    <FormDialog eyebrow="API keys" title="Make an API key" verb="Make key" onClose={onClose} onSubmit={go}>
      <div style={FIELDS_GRID}>
        <div className="field"><label htmlFor="mk-l">Name</label><input id="mk-l" name="label" className="input" maxLength={60} value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} /><small className="muted">Like the app that will use it.</small></div>
        <div className="field"><label htmlFor="mk-m">Kind</label><select id="mk-m" name="mode" className="select" value={f.mode} onChange={(e) => setF({ ...f, mode: e.target.value })}>
          <option value="test">Test: sends nothing, costs nothing</option><option value="live">Live: sends and charges credits</option></select></div>
      </div>
      <div className="field"><label htmlFor="mk-c">Only from these addresses (optional)</label><input id="mk-c" name="allowedCidrs" className="input num" value={f.cidrs} onChange={(e) => setF({ ...f, cidrs: e.target.value })} placeholder="203.0.113.10, 198.51.100.0/24" />
        <small className="muted">Your servers’ addresses, separated by commas. Leave empty to allow any address.</small></div>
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

function Shown({ title, value, line, onClose }: { title: string; value: string; line: string; onClose: () => void }) {
  const [copied, setCopied] = useState<"" | "yes" | "no">("");
  return (
    <FormDialog eyebrow="Shown once" title={title} verb="I’ve saved it" hideCancel onClose={onClose} onSubmit={async () => { onClose(); }}>
      <div className="field"><label htmlFor="sh-v">Copy it now</label>
        <input id="sh-v" className="input num" readOnly value={value} onFocus={(e) => e.currentTarget.select()} /></div>
      <div><button type="button" className="btn ghost sm" onClick={() => (navigator.clipboard ? navigator.clipboard.writeText(value) : Promise.reject()).then(() => setCopied("yes"), () => setCopied("no"))}>{copied === "yes" ? "Copied" : "Copy"}</button></div>
      <p className="small" aria-live="polite">{copied === "no" ? "Your browser didn’t let us copy it. Select the text above and copy it yourself. " : ""}{line}</p>
    </FormDialog>
  );
}
