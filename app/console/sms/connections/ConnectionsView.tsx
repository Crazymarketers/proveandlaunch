/**
 * Console SMPP & HTTP (client): every person's SMS sign-in (one per person, for the HTTP API and SMPP; the business
 * owner sets the password, migration 0106), any old HTTP API key still on, and where delivery reports go. We can't
 * make sign-ins or passwords here any more; we tune a sign-in's speed, connections and message types, and lock it.
 * Nothing here can read a password, a key's secret or a webhook's full address. Locking and revoking stop traffic at
 * once, so each is confirmed first, and each is checked and audited on the server.
 */
"use client";
import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRun } from "@/components/console/useRun";
import { FIELDS_GRID, FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { PlatformApiKey, PlatformWebhook, SmppLoginView } from "@/products/messaging/messaging";
import { changeApiKey, updateSmppLogin } from "../actions";
import { ago, CLASS_LABEL } from "../format";

const CLASSES = ["otp", "transactional", "marketing"] as const;
const LOGIN_STATUS: Record<string, [string, string]> = { active: ["Active", "ok"], locked: ["Locked", "warn"], disabled: ["Turned off", "warn"] };
const day = (d: Date | null) => (d ? ago(d) : "never");
const int = (s: string) => (/^\d+$/.test(s.trim()) ? Number(s.trim()) : NaN);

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
  const [confirm, setConfirm] = useState<{ l: SmppLoginView; what: "locked" | "disabled" | "active" } | null>(null);
  const [key, setKey] = useState<{ k: PlatformApiKey; what: "limits" | "revoke" } | null>(null);
  const activeKeys = keys.filter((k) => k.status === "active");
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">SMPP &amp; HTTP</h1>
        <p className="lede">How businesses connect to send: each person’s SMS sign-in for the API and SMPP (their owner sets the password), and where delivery reports go.</p></div></div>
      {tabs}
      <div className="field" style={{ maxWidth: 320 }}><label htmlFor="cn-b">Show</label>
        <select id="cn-b" className="select" value={tenant} onChange={(e) => router.push(e.target.value ? `/console/sms/connections?tenant=${e.target.value}` : "/console/sms/connections")}>
          <option value="">Every business</option>{businesses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></div>

      <section className="panel" aria-labelledby="cn-s"><div className="panel-h"><h2 className="h2" id="cn-s">SMS sign-ins</h2><span className="small muted">{logins.filter((l) => l.userId).length} people</span></div>
        {logins.length ? <div className="list">{logins.map((l) => {
          const [st, tone] = LOGIN_STATUS[l.status] ?? [l.status, "warn"];
          return (
            <div className="li" key={l.id} style={{ flexWrap: "wrap" }}><span className="grow"><b className="small">{biz(l.tenantId)} · {l.userId ? "Person’s sign-in" : "Old business login, stays off"}</b>
              <small>Username <span className="num">{l.systemId}</span> · {l.tps} a second · {l.maxBinds} {l.maxBinds === 1 ? "connection" : "connections"} · {l.classes.map((c) => CLASS_LABEL[c] ?? c).join(", ")}</small>
              <small>From {l.allowedCidrs.length ? <span className="num">{l.allowedCidrs.join(", ")}</span> : "nowhere yet"} · last connected {day(l.lastBindAt)}</small></span>
              <span className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                <span className={"st " + tone}>{st}</span>
                <button type="button" className="btn ghost sm" onClick={() => setForm({ loginId: l.id, tenantId: l.tenantId, label: l.label, cidrs: l.allowedCidrs.join(", "), tps: String(l.tps), maxBinds: String(l.maxBinds), classes: l.classes })} aria-label={`Change ${l.systemId}`}>Change</button>
                {/* A person's sign-in: Lock and Unlock change only the platform's own lock, never the owner's switch (S-341). */}
                {l.userId && l.status !== "locked" ? <button type="button" className="btn ghost sm" onClick={() => setConfirm({ l, what: "locked" })} aria-label={`Lock ${l.systemId}`}>Lock</button>
                  : l.userId ? <button type="button" className="btn ghost sm" onClick={() => setConfirm({ l, what: "active" })} aria-label={`Unlock ${l.systemId}`}>Unlock</button> : null}
              </span></div>);
        })}</div> : <div className="empty"><b className="h2">No SMS sign-ins yet</b><span className="small">A business owner sets each person’s SMS password on their SMS Developers page; it shows here once set.</span></div>}
      </section>

      <section className="panel" aria-labelledby="cn-k"><div className="panel-h"><h2 className="h2" id="cn-k">HTTP API keys</h2><span className="small muted">{activeKeys.length} still on · replaced by SMS sign-ins</span></div>
        {keys.length ? <div className="list">{keys.map((k) => (
          <div className="li" key={k.id} style={{ flexWrap: "wrap" }}><span className="grow"><b className="small">{biz(k.tenantId)} · {k.label}</b>
            <small><span className="num">{k.prefix}…</span> · {k.mode === "test" ? "Test" : "Live"} · {k.tps} a second · {k.classes.map((c) => CLASS_LABEL[c] ?? c).join(", ")}{k.allowedCidrs.length ? <> · only from <span className="num">{k.allowedCidrs.join(", ")}</span></> : " · any address"}</small>
            <small>Made {ago(k.createdAt)} · last used {day(k.lastUsedAt)}</small></span>
            {k.status === "active" ? <span className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <button type="button" className="btn ghost sm" onClick={() => setKey({ k, what: "limits" })} aria-label={`Change the limits of ${k.prefix}`}>Change limits</button>
              <button type="button" className="btn ghost sm" onClick={() => setKey({ k, what: "revoke" })} aria-label={`Revoke ${k.prefix}`}>Revoke</button></span>
              : <span className="tag ghost">Revoked</span>}</div>))}</div>
          : <div className="empty"><b className="h2">No API keys</b><span className="small">Businesses no longer make keys: each person signs in with their SMS username and password.</span></div>}
      </section>

      <section className="panel" aria-labelledby="cn-w"><div className="panel-h"><h2 className="h2" id="cn-w">Delivery report webhooks</h2><span className="small muted">address shown by host only</span></div>
        {hooks.length ? <div className="list">{hooks.map((h) => (
          <div className="li" key={h.tenantId}><span className="grow"><b className="small">{biz(h.tenantId)}</b>
            <small>{h.host ? <>Reports go to <span className="num">{h.host}</span></> : "No address: reports are kept for the API only"} · signing secret version {h.secretVersion} · changed {ago(h.updatedAt)}</small></span>
            <Link className="btn ghost sm" href={`/console/sms/traffic?tenant=${h.tenantId}`} aria-label={`See ${biz(h.tenantId)}’s traffic`}>See traffic</Link></div>))}</div>
          : <div className="empty"><b className="h2">No webhooks set</b><span className="small">A business sets its address on its SMS Developers page; reports for it are signed with its own secret.</span></div>}
      </section>

      {form && form.loginId && <LoginDialog f={form} businesses={businesses} onClose={() => setForm(null)} submit={(i) =>
        runForm(run, updateSmppLogin({ loginId: form.loginId, label: i.label, tps: i.tps, maxBinds: i.maxBinds, classes: i.classes }), () => setForm(null))} />}
      {confirm && <FormDialog eyebrow={`${biz(confirm.l.tenantId)} · ${confirm.l.systemId}`} danger={confirm.what !== "active"}
        title={confirm.what === "active" ? "Unlock this sign-in?" : "Lock this sign-in?"}
        verb={confirm.what === "active" ? "Unlock sign-in" : "Lock sign-in"} onClose={() => setConfirm(null)}
        onSubmit={() => runForm(run, updateSmppLogin({ loginId: confirm.l.id, status: confirm.what }), () => setConfirm(null))}>
        <p className="small">{confirm.what === "active" ? "The person can send again, if their owner hasn’t switched their sign-in off."
          : "New connections and API requests are refused at once and open SMPP connections end at their next bind. Unlock it to let the person back in."}</p>
      </FormDialog>}
      {key && (key.what === "revoke" ? <ReasonDialog title={`Revoke ${key.k.prefix}…?`} eyebrow={biz(key.k.tenantId)} verb="Revoke key" danger
        body="Requests with this key are refused from now on. A revoked key can’t be turned back on; the business makes a new one."
        onClose={() => setKey(null)} submit={(reason) => runForm(run, changeApiKey({ action: "revoke", keyId: key.k.id, reason }), () => setKey(null))} />
        : <KeyLimits k={key.k} biz={biz(key.k.tenantId)} onClose={() => setKey(null)}
          submit={(i) => runForm(run, changeApiKey({ action: "limits", keyId: key.k.id, ...i }), () => setKey(null))} />)}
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

function LoginDialog({ f, businesses, onClose, submit }: { f: LoginForm; businesses: { id: string; name: string }[]; onClose: () => void;
  submit: (i: { tenantId: string; label: string; tps: number; maxBinds: number; classes: string[] }) => Promise<FormError> }) {
  const [v, setV] = useState(f);
  const go = async () => {
    if (!v.label.trim()) return { error: "Give the sign-in a name.", field: "label" };
    if (!(int(v.tps) >= 1 && int(v.tps) <= 1000)) return { error: "Use 1 to 1,000 messages a second.", field: "tps" };
    if (!(int(v.maxBinds) >= 1 && int(v.maxBinds) <= 20)) return { error: "Use 1 to 20 connections.", field: "maxBinds" };
    if (!v.classes.length) return { error: "Allow at least one kind of message.", field: "classes" };
    return submit({ tenantId: v.tenantId, label: v.label.trim(), tps: int(v.tps), maxBinds: int(v.maxBinds), classes: v.classes });
  };
  return (
    <FormDialog eyebrow="SMS sign-ins" title="Change SMS sign-in" verb="Save sign-in" onClose={onClose} onSubmit={go} wide>
      <div style={FIELDS_GRID}>
        <div className="field"><label htmlFor="lg-b">Business</label><select id="lg-b" name="tenantId" className="select" value={v.tenantId} disabled={!!f.loginId} onChange={(e) => setV({ ...v, tenantId: e.target.value })}>
          {businesses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></div>
        <div className="field"><label htmlFor="lg-l">Name</label><input id="lg-l" name="label" className="input" maxLength={60} value={v.label} onChange={(e) => setV({ ...v, label: e.target.value })} /></div>
        <div className="field"><label htmlFor="lg-t">Messages a second</label><input id="lg-t" name="tps" className="input num" inputMode="numeric" value={v.tps} onChange={(e) => setV({ ...v, tps: e.target.value })} /></div>
        <div className="field"><label htmlFor="lg-m">Connections at once</label><input id="lg-m" name="maxBinds" className="input num" inputMode="numeric" value={v.maxBinds} onChange={(e) => setV({ ...v, maxBinds: e.target.value })} /></div>
      </div>
      {/* The addresses are the business owner's to set (S-341), so the console shows them without changing them. */}
      <p className="small muted">May connect from {v.cidrs ? <span className="num">{v.cidrs}</span> : "nowhere yet"}. The business owner sets these addresses.</p>
      <Classes value={v.classes} set={(c) => setV({ ...v, classes: c })} />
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
