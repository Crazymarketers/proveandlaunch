"use client";
/**
 * Console SMPP & HTTP (client): SMPP logins we issue to businesses, every business's HTTP API keys, and where their
 * delivery reports go. A new SMPP password comes back once from the server and is shown once (ShownOnce); nothing
 * here can read a password, a key's secret or a webhook's full address. Locking a login, a new password and revoking
 * a key stop traffic at once, so each is confirmed first, and each is checked and audited on the server.
 */

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRun } from "@/components/console/useRun";
import { FIELDS_GRID, FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import { ShownOnce } from "@/components/sms/ShownOnce";
import type { PlatformApiKey, PlatformWebhook, SmppLoginView } from "@/modules/messaging";
import { changeApiKey, createSmppLogin, resetSmppPassword, updateSmppLogin } from "../actions";
import { ago, CLASS_LABEL } from "../format";

const CLASSES = ["otp", "transactional", "marketing"] as const;
const LOGIN_STATUS: Record<string, [string, string]> = { active: ["Active", "ok"], locked: ["Locked", "warn"], disabled: ["Turned off", "warn"] };
const day = (d: Date | null) => (d ? ago(d) : "never");
const int = (s: string) => (/^\d+$/.test(s.trim()) ? Number(s.trim()) : NaN);
const list = (s: string) => s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);

type LoginForm = { loginId?: string; tenantId: string; label: string; cidrs: string; tps: string; maxBinds: string; classes: string[] };

/** Renders the SMPP & HTTP page. */
export function ConnectionsView({ logins, keys, hooks, businesses, tenant, tabs }: {
  logins: SmppLoginView[]; keys: PlatformApiKey[]; hooks: PlatformWebhook[]; businesses: { id: string; name: string }[]; tenant: string; tabs: ReactNode;
}) {
  const { run } = useRun();
  const router = useRouter();
  const name = new Map(businesses.map((b) => [b.id, b.name]));
  const biz = (id: string) => name.get(id) ?? "A business without SMS";
  const [form, setForm] = useState<LoginForm | null>(null);
  const [confirm, setConfirm] = useState<{ l: SmppLoginView; what: "password" | "locked" | "disabled" | "active" } | null>(null);
  const [key, setKey] = useState<{ k: PlatformApiKey; what: "limits" | "revoke" } | null>(null);
  const [shown, setShown] = useState<{ title: string; value: string; line: string } | null>(null);
  const blank = (): LoginForm => ({ tenantId: tenant || businesses[0]?.id || "", label: "SMPP", cidrs: "", tps: "10", maxBinds: "2", classes: ["transactional", "marketing"] });
  const activeKeys = keys.filter((k) => k.status === "active");
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">SMPP &amp; HTTP</h1>
        <p className="lede">How businesses connect to send: SMPP logins we issue, the API keys they make, and where their delivery reports go.</p></div>
        <div className="ph-r"><button type="button" className="btn lime" onClick={() => setForm(blank())} disabled={!businesses.length}>Make SMPP login</button></div></div>
      {tabs}
      <div className="field" style={{ maxWidth: 320 }}><label htmlFor="cn-b">Show</label>
        <select id="cn-b" className="select" value={tenant} onChange={(e) => router.push(e.target.value ? `/console/sms/connections?tenant=${e.target.value}` : "/console/sms/connections")}>
          <option value="">Every business</option>{businesses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></div>

      <section className="panel" aria-labelledby="cn-s"><div className="panel-h"><h2 className="h2" id="cn-s">SMPP logins</h2><span className="small muted">{logins.length} issued</span></div>
        {logins.length ? <div className="list">{logins.map((l) => {
          const [st, tone] = LOGIN_STATUS[l.status] ?? [l.status, "warn"];
          return (
            <div className="li" key={l.id} style={{ flexWrap: "wrap" }}><span className="grow"><b className="small">{biz(l.tenantId)} · {l.label}</b>
              <small>System ID <span className="num">{l.systemId}</span> · {l.tps} a second · {l.maxBinds} {l.maxBinds === 1 ? "connection" : "connections"} · {l.classes.map((c) => CLASS_LABEL[c] ?? c).join(", ")}</small>
              <small>Only from <span className="num">{l.allowedCidrs.join(", ")}</span> · last connected {day(l.lastBindAt)}</small></span>
              <span className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                <span className={"st " + tone}>{st}</span>
                <button type="button" className="btn ghost sm" onClick={() => setForm({ loginId: l.id, tenantId: l.tenantId, label: l.label, cidrs: l.allowedCidrs.join(", "), tps: String(l.tps), maxBinds: String(l.maxBinds), classes: l.classes })} aria-label={`Change ${l.systemId}`}>Change</button>
                <button type="button" className="btn ghost sm" onClick={() => setConfirm({ l, what: "password" })} aria-label={`Make a new password for ${l.systemId}`}>New password</button>
                {l.status === "active" ? <button type="button" className="btn ghost sm" onClick={() => setConfirm({ l, what: "locked" })} aria-label={`Lock ${l.systemId}`}>Lock</button>
                  : <button type="button" className="btn ghost sm" onClick={() => setConfirm({ l, what: "active" })} aria-label={`Unlock ${l.systemId}`}>Unlock</button>}
              </span></div>);
        })}</div> : <div className="empty"><b className="h2">No SMPP logins yet</b><span className="small">Make one for a business that sends from its own SMPP client. You’ll need the addresses it connects from.</span>
          <button type="button" className="btn ghost" onClick={() => setForm(blank())} disabled={!businesses.length}>Make SMPP login</button></div>}
      </section>

      <section className="panel" aria-labelledby="cn-k"><div className="panel-h"><h2 className="h2" id="cn-k">HTTP API keys</h2><span className="small muted">{activeKeys.length} in use · businesses make their own</span></div>
        {keys.length ? <div className="list">{keys.map((k) => (
          <div className="li" key={k.id} style={{ flexWrap: "wrap" }}><span className="grow"><b className="small">{biz(k.tenantId)} · {k.label}</b>
            <small><span className="num">{k.prefix}…</span> · {k.mode === "test" ? "Test" : "Live"} · {k.tps} a second · {k.classes.map((c) => CLASS_LABEL[c] ?? c).join(", ")}{k.allowedCidrs.length ? <> · only from <span className="num">{k.allowedCidrs.join(", ")}</span></> : " · any address"}</small>
            <small>Made {ago(k.createdAt)} · last used {day(k.lastUsedAt)}</small></span>
            {k.status === "active" ? <span className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <button type="button" className="btn ghost sm" onClick={() => setKey({ k, what: "limits" })} aria-label={`Change the limits of ${k.prefix}`}>Change limits</button>
              <button type="button" className="btn ghost sm" onClick={() => setKey({ k, what: "revoke" })} aria-label={`Revoke ${k.prefix}`}>Revoke</button></span>
              : <span className="tag ghost">Revoked</span>}</div>))}</div>
          : <div className="empty"><b className="h2">No API keys yet</b><span className="small">Businesses make keys on their SMS Developers page. Their speed and message types are set here.</span></div>}
      </section>

      <section className="panel" aria-labelledby="cn-w"><div className="panel-h"><h2 className="h2" id="cn-w">Delivery report webhooks</h2><span className="small muted">address shown by host only</span></div>
        {hooks.length ? <div className="list">{hooks.map((h) => (
          <div className="li" key={h.tenantId}><span className="grow"><b className="small">{biz(h.tenantId)}</b>
            <small>{h.host ? <>Reports go to <span className="num">{h.host}</span></> : "No address: reports are kept for the API only"} · signing secret version {h.secretVersion} · changed {ago(h.updatedAt)}</small></span>
            <Link className="btn ghost sm" href={`/console/sms/traffic?tenant=${h.tenantId}`} aria-label={`See ${biz(h.tenantId)}’s traffic`}>See traffic</Link></div>))}</div>
          : <div className="empty"><b className="h2">No webhooks set</b><span className="small">A business sets its address on its SMS Developers page; reports for it are signed with its own secret.</span></div>}
      </section>

      {form && <LoginDialog f={form} businesses={businesses} onClose={() => setForm(null)} submit={(i) => {
        if (!form.loginId) return runForm(run, createSmppLogin(i), () => setForm(null));
        return runForm(run, updateSmppLogin({ loginId: form.loginId, label: i.label, allowedCidrs: i.allowedCidrs, tps: i.tps, maxBinds: i.maxBinds, classes: i.classes }), () => setForm(null));
      }} onMade={(pw, systemId) => setShown({ title: `Password for ${systemId}`, value: pw, line: "Give it to the business over a safe channel. We keep only a fingerprint, so it can’t be shown again." })} />}
      {confirm && <FormDialog eyebrow={`${biz(confirm.l.tenantId)} · ${confirm.l.systemId}`} danger={confirm.what !== "active"}
        title={confirm.what === "password" ? "Make a new password?" : confirm.what === "active" ? "Unlock this login?" : "Lock this login?"}
        verb={confirm.what === "password" ? "Make new password" : confirm.what === "active" ? "Unlock login" : "Lock login"} onClose={() => setConfirm(null)}
        onSubmit={async () => {
          if (confirm.what === "password") {
            let pw: string | null = null;
            const err = await run(resetSmppPassword({ loginId: confirm.l.id }), { onOk: (r) => { pw = (r.data as { password?: string })?.password ?? null; } });
            if (err) return { error: err };
            const sid = confirm.l.systemId; setConfirm(null);
            if (pw) setShown({ title: `New password for ${sid}`, value: pw, line: "The old password stopped working. Give this one to the business over a safe channel; it can’t be shown again." });
            return;
          }
          return runForm(run, updateSmppLogin({ loginId: confirm.l.id, status: confirm.what }), () => setConfirm(null));
        }}>
        <p className="small">{confirm.what === "password" ? "The old password stops working at once; connections using it are refused at their next bind. The new one is shown once."
          : confirm.what === "active" ? "The business can connect again from its allowed addresses." : "New connections are refused at once and open ones end at their next bind. Unlock it to let the business back in."}</p>
      </FormDialog>}
      {key && (key.what === "revoke" ? <ReasonDialog title={`Revoke ${key.k.prefix}…?`} eyebrow={biz(key.k.tenantId)} verb="Revoke key" danger
        body="Requests with this key are refused from now on. A revoked key can’t be turned back on; the business makes a new one."
        onClose={() => setKey(null)} submit={(reason) => runForm(run, changeApiKey({ action: "revoke", keyId: key.k.id, reason }), () => setKey(null))} />
        : <KeyLimits k={key.k} biz={biz(key.k.tenantId)} onClose={() => setKey(null)}
          submit={(i) => runForm(run, changeApiKey({ action: "limits", keyId: key.k.id, ...i }), () => setKey(null))} />)}
      {shown && <ShownOnce {...shown} onClose={() => setShown(null)} />}
    </>
  );
}

/** Message type checkboxes; one-time codes and transactional skip the promotional rules, so the note says so. */
function Classes({ value, set }: { value: string[]; set: (v: string[]) => void }) {
  return (
    <fieldset className="stack s4" style={{ border: 0, padding: 0, margin: 0 }}><legend className="flabel">Message types it may send</legend>
      {CLASSES.map((c, i) => <label key={c} className="check small"><input type="checkbox" name={i === 0 ? "classes" : undefined} checked={value.includes(c)}
        onChange={(e) => set(e.target.checked ? [...value, c] : value.filter((x) => x !== c))} /> {CLASS_LABEL[c]}</label>)}
      <small className="muted">One-time codes and transactional skip the do-not-disturb list and promotion hours. Allow them only for a business you’ve checked.</small>
    </fieldset>
  );
}

function LoginDialog({ f, businesses, onClose, submit, onMade }: { f: LoginForm; businesses: { id: string; name: string }[]; onClose: () => void;
  submit: (i: { tenantId: string; label: string; allowedCidrs: string[]; tps: number; maxBinds: number; classes: string[] }) => Promise<FormError>;
  onMade: (password: string, systemId: string) => void }) {
  const { run } = useRun();
  const [v, setV] = useState(f);
  const go = async () => {
    if (!v.tenantId) return { error: "Pick a business.", field: "tenantId" };
    if (!v.label.trim()) return { error: "Give the login a name.", field: "label" };
    if (!list(v.cidrs).length) return { error: "Add at least one address the business connects from.", field: "allowedCidrs" };
    if (!(int(v.tps) >= 1 && int(v.tps) <= 1000)) return { error: "Use 1 to 1,000 messages a second.", field: "tps" };
    if (!(int(v.maxBinds) >= 1 && int(v.maxBinds) <= 20)) return { error: "Use 1 to 20 connections.", field: "maxBinds" };
    if (!v.classes.length) return { error: "Allow at least one kind of message.", field: "classes" };
    const input = { tenantId: v.tenantId, label: v.label.trim(), allowedCidrs: list(v.cidrs), tps: int(v.tps), maxBinds: int(v.maxBinds), classes: v.classes };
    if (f.loginId) return submit(input);
    // A new login: the password comes back once, so read it from the result rather than through submit.
    let made: { password: string; systemId: string } | null = null;
    const err = await run(createSmppLogin(input), { onOk: (r) => { const d = r.data as { password?: string; login?: { systemId: string } }; if (d?.password && d.login) made = { password: d.password, systemId: d.login.systemId }; } });
    if (err) return { error: err };
    onClose();
    if (made) { const m = made as { password: string; systemId: string }; onMade(m.password, m.systemId); }
  };
  return (
    <FormDialog eyebrow="SMPP logins" title={f.loginId ? "Change SMPP login" : "Make SMPP login"} verb={f.loginId ? "Save login" : "Make login"} onClose={onClose} onSubmit={go} wide>
      <div style={FIELDS_GRID}>
        <div className="field"><label htmlFor="lg-b">Business</label><select id="lg-b" name="tenantId" className="select" value={v.tenantId} disabled={!!f.loginId} onChange={(e) => setV({ ...v, tenantId: e.target.value })}>
          {businesses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></div>
        <div className="field"><label htmlFor="lg-l">Name</label><input id="lg-l" name="label" className="input" maxLength={60} value={v.label} onChange={(e) => setV({ ...v, label: e.target.value })} /></div>
        <div className="field"><label htmlFor="lg-t">Messages a second</label><input id="lg-t" name="tps" className="input num" inputMode="numeric" value={v.tps} onChange={(e) => setV({ ...v, tps: e.target.value })} /></div>
        <div className="field"><label htmlFor="lg-m">Connections at once</label><input id="lg-m" name="maxBinds" className="input num" inputMode="numeric" value={v.maxBinds} onChange={(e) => setV({ ...v, maxBinds: e.target.value })} /></div>
      </div>
      <div className="field"><label htmlFor="lg-c">Addresses it connects from</label><input id="lg-c" name="allowedCidrs" className="input num" value={v.cidrs} onChange={(e) => setV({ ...v, cidrs: e.target.value })} />
        <small className="muted">Separate with commas, like 203.0.113.7, 198.51.100.0/24. Connections from anywhere else are refused.</small></div>
      <Classes value={v.classes} set={(c) => setV({ ...v, classes: c })} />
      {!f.loginId && <p className="small muted">The system ID and password are made for you. The password is shown once, next.</p>}
    </FormDialog>
  );
}

function KeyLimits({ k, biz, onClose, submit }: { k: PlatformApiKey; biz: string; onClose: () => void;
  submit: (i: { tps: number; classes: string[]; reason: string }) => Promise<FormError> }) {
  const [tps, setTps] = useState(String(k.tps));
  const [classes, setClasses] = useState<string[]>(k.classes);
  const [reason, setReason] = useState("");
  const go = async () => {
    if (!(int(tps) >= 1 && int(tps) <= 1000)) return { error: "Use 1 to 1,000 messages a second.", field: "tps" };
    if (!classes.length) return { error: "Allow at least one kind of message.", field: "classes" };
    if (!reason.trim()) return { error: "Say why the limits change.", field: "reason" };
    return submit({ tps: int(tps), classes, reason: reason.trim() });
  };
  return (
    <FormDialog eyebrow={biz} title={`Limits for ${k.prefix}…`} verb="Save limits" onClose={onClose} onSubmit={go}>
      <div className="field"><label htmlFor="kl-t">Messages a second</label><input id="kl-t" name="tps" className="input num" inputMode="numeric" value={tps} onChange={(e) => setTps(e.target.value)} /></div>
      <Classes value={classes} set={setClasses} />
      <div className="field"><label htmlFor="kl-r">Why (saved in the audit log)</label><input id="kl-r" name="reason" className="input" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} /></div>
    </FormDialog>
  );
}

function ReasonDialog({ title, eyebrow, verb, danger, body, onClose, submit }: { title: string; eyebrow: string; verb: string; danger?: boolean; body: string;
  onClose: () => void; submit: (reason: string) => Promise<FormError> }) {
  const [reason, setReason] = useState("");
  return (
    <FormDialog eyebrow={eyebrow} title={title} verb={verb} danger={danger} onClose={onClose} onSubmit={async () => (reason.trim() ? submit(reason.trim()) : { error: "Say why, so the business can be told.", field: "reason" })}>
      <p className="small">{body}</p>
      <div className="field"><label htmlFor="rd-r">Why (saved in the audit log)</label><input id="rd-r" name="reason" className="input" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} /></div>
    </FormDialog>
  );
}
