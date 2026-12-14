"use client";
/**
 * Console SMS partners (client): the partner table and its forms. Passwords are typed once and never shown or sent
 * back; a new partner starts paused until its password is set, so nothing is sent through a half-made connection.
 */

import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FIELDS_GRID, FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import { PasswordInput } from "@/components/ui/PasswordInput";
import type { PartnerView } from "@/modules/messaging";
import { publishPartnerPrice, savePartner, setPartnerPassword } from "../actions";
import { ago, minorDigits, n, pct } from "../format";

type Form = { partnerId?: string; name: string; host: string; port: string; tls: boolean; privateLink: boolean; reportIdFormat: "same" | "dec_to_hex" | "hex_to_dec";
  systemId: string; binds: string; tps: string; windowSize: string; currency: string; status: PartnerView["status"] };
const BLANK: Form = { name: "", host: "", port: "2775", tls: true, privateLink: false, reportIdFormat: "same", systemId: "", binds: "1", tps: "10", windowSize: "10", currency: "NGN", status: "paused" };
const toForm = (p: PartnerView): Form => ({ partnerId: p.id, name: p.name, host: p.host, port: String(p.port), tls: p.tls, privateLink: p.privateLink,
  reportIdFormat: p.reportIdFormat as Form["reportIdFormat"], systemId: p.systemId ?? "", binds: String(p.binds), tps: String(p.tps), windowSize: String(p.windowSize), currency: p.currency, status: p.status });
const STATUS: Record<PartnerView["status"], string> = { active: "Sending", paused: "Paused", demoted: "Moved back" };

/** Renders the partners page. */
export function PartnersView({ partners, openAdd, tabs }: { partners: PartnerView[]; openAdd: boolean; tabs: ReactNode }) {
  const { run, fire } = useRun();
  const [edit, setEdit] = useState<Form | null>(openAdd ? BLANK : null);
  const [pw, setPw] = useState<PartnerView | null>(null);
  const [price, setPrice] = useState<PartnerView | null>(null);
  const toggle = (p: PartnerView) => fire(savePartner({ ...numbers(toForm(p)), status: p.status === "paused" ? "active" : "paused" }));
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">Partners</h1>
        <p className="lede">The networks and aggregators we send through. Their names, addresses and costs stay on this console.</p></div>
        <div className="ph-r"><button type="button" className="btn lime" onClick={() => setEdit(BLANK)}>Add partner</button></div></div>
      {tabs}
      {partners.length ? (
        <><div className="tbl-wrap wide-only" role="region" aria-label="Partners" tabIndex={0}><table className="tbl"><thead><tr>
          <th>Partner</th><th className="r">Connections</th><th className="r">Sent (24h)</th><th className="r">Delivered</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
          {partners.map((p) => (
            <tr key={p.id}>
              <td><b className="small">{p.name}</b><small className="muted"><span className="num">{p.host}:{p.port}</span> · {p.currency} · {p.tls ? "TLS" : p.privateLink ? "Private line" : "No TLS"}</small></td>
              <td className="r num">{p.bindsUp ?? 0}/{p.binds}<small className="muted">{p.tps}/s</small></td>
              <td className="r num">{n(p.sent24)}</td>
              <td className="r num">{pct(p.delivered24, p.sent24)}</td>
              <td>{!p.hasPassword ? <button type="button" className="btn ghost sm" onClick={() => setPw(p)} aria-label={`Set password for ${p.name}`}>Set password</button> : p.downSince ? <span className="st warn">Down {ago(p.downSince)}</span>
                : <span className={"st " + (p.status === "active" ? "ok" : "warn")}>{STATUS[p.status]}{p.status === "demoted" && p.demotedByHand ? " by hand" : ""}</span>}</td>
              <td className="acts">
                <button type="button" className="btn ghost sm" onClick={() => setEdit(toForm(p))} aria-label={`Change ${p.name}`}>Change</button>
                <button type="button" className="btn ghost sm" onClick={() => setPrice(p)} aria-label={`Add a buying price for ${p.name}`}>Add price</button>
                <button type="button" className="btn ghost sm" onClick={() => toggle(p)} disabled={!p.hasPassword && p.status === "paused"}
                  aria-label={`${p.status === "paused" ? "Start sending through" : "Pause"} ${p.name}`}>{p.status === "paused" ? "Start sending" : "Pause"}</button>
              </td>
            </tr>))}
        </tbody></table></div>
        <section className="panel narrow-only" aria-label="Partners"><div className="list">{partners.map((p) => (
          <div className="li" key={p.id} style={{ flexWrap: "wrap" }}><span className="grow"><b className="small">{p.name}</b>
            <small>{p.bindsUp ?? 0}/{p.binds} up · {n(p.sent24)} sent · {pct(p.delivered24, p.sent24)} delivered · {!p.hasPassword ? "no password" : p.downSince ? `down ${ago(p.downSince)}` : STATUS[p.status].toLowerCase()}</small></span>
            <span className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              {!p.hasPassword && <button type="button" className="btn ghost sm" onClick={() => setPw(p)} aria-label={`Set password for ${p.name}`}>Set password</button>}
              <button type="button" className="btn ghost sm" onClick={() => setEdit(toForm(p))} aria-label={`Change ${p.name}`}>Change</button>
              <button type="button" className="btn ghost sm" onClick={() => setPrice(p)} aria-label={`Add a buying price for ${p.name}`}>Add price</button>
              <button type="button" className="btn ghost sm" onClick={() => toggle(p)} disabled={!p.hasPassword && p.status === "paused"}
                aria-label={`${p.status === "paused" ? "Start sending through" : "Pause"} ${p.name}`}>{p.status === "paused" ? "Start sending" : "Pause"}</button></span></div>))}</div></section></>
      ) : <section className="panel empty"><h2 className="h2">No partners yet</h2><span className="small">Add the first network or aggregator you send through. It starts paused until you set its password.</span>
        <button type="button" className="btn ghost" onClick={() => setEdit(BLANK)}>Add partner</button></section>}
      {edit && <PartnerDialog form={edit} onClose={() => setEdit(null)} onPassword={edit.partnerId ? () => { const x = partners.find((y) => y.id === edit.partnerId); setEdit(null); if (x) setPw(x); } : undefined} submit={(f) => runForm(run, savePartner(numbers(f)), () => setEdit(null))} />}
      {pw && <PasswordDialog partner={pw} onClose={() => setPw(null)} submit={(password) => runForm(run, setPartnerPassword({ partnerId: pw.id, password }), () => setPw(null))} />}
      {price && <PriceDialog partner={price} onClose={() => setPrice(null)} submit={(i) => runForm(run, publishPartnerPrice({ partnerId: price.id, ...i }), () => setPrice(null))} />}
    </>
  );
}

/** The form's text boxes as the numbers the server checks. */
function numbers(f: Form) {
  return { ...(f.partnerId ? { partnerId: f.partnerId } : {}), name: f.name.trim(), kind: "smpp" as const, host: f.host.trim(), port: Number(f.port), tls: f.tls,
    privateLink: f.privateLink, reportIdFormat: f.reportIdFormat, systemId: f.systemId.trim(), binds: Number(f.binds), tps: Number(f.tps),
    windowSize: Number(f.windowSize), currency: f.currency.trim().toUpperCase(), status: f.status };
}

function PartnerDialog({ form, onClose, onPassword, submit }: { form: Form; onClose: () => void; onPassword?: () => void; submit: (f: Form) => Promise<FormError> }) {
  const [f, setF] = useState(form);
  const set = <K extends keyof Form>(k: K) => (v: Form[K]) => setF({ ...f, [k]: v });
  const text = (k: keyof Form, label: string, hint?: string, mode?: "numeric") => (
    <div className="field"><label htmlFor={"pf-" + k}>{label}</label>
      <input id={"pf-" + k} name={k} className="input" inputMode={mode} autoComplete="off" spellCheck={false} value={String(f[k] ?? "")} onChange={(e) => set(k)(e.target.value as never)} />
      {hint && <small className="muted">{hint}</small>}</div>);
  return (
    <FormDialog eyebrow="SMS partner" title={form.partnerId ? `Change ${form.name}` : "Add a partner"} verb={form.partnerId ? "Save partner" : "Add partner"} wide onClose={onClose} onSubmit={() => submit(f)}>
      <div style={FIELDS_GRID}>
        {text("name", "Name", "Only the super admin sees it.")}
        {text("systemId", "SMPP system id", "Up to 15 characters, as the partner gave it.")}
        {text("host", "Host", "Name or IPv4 address, without the port.")}
        {text("port", "Port", "1024 or above.", "numeric")}
        {text("binds", "Connections", "1 to 20.", "numeric")}
        {text("tps", "Messages a second", "The partner's limit, 1 to 5,000.", "numeric")}
        {text("windowSize", "Window", "Messages waiting for an answer at once, 1 to 500.", "numeric")}
        {text("currency", "Currency it bills in", "Three letters, like NGN.")}
        <div className="field"><label htmlFor="pf-rid">Delivery report ids</label>
          <select id="pf-rid" name="reportIdFormat" className="select" value={f.reportIdFormat} onChange={(e) => set("reportIdFormat")(e.target.value as Form["reportIdFormat"])}>
            <option value="same">Same as on sending</option><option value="dec_to_hex">Sent in decimal, reported in hex</option><option value="hex_to_dec">Sent in hex, reported in decimal</option></select>
          <small className="muted">Ask the partner; most use the same id.</small></div>
      </div>
      <label className="check small"><input type="checkbox" checked={f.tls} onChange={(e) => set("tls")(e.target.checked)} /> Connect with TLS</label>
      <label className="check small"><input type="checkbox" checked={f.privateLink} onChange={(e) => set("privateLink")(e.target.checked)} /> Reached over a private line or VPN</label>
      {onPassword && <div className="row" style={{ gap: 12, flexWrap: "wrap" }}><span className="small">The password is never shown. To change it, set a new one.</span>
        <button type="button" className="btn ghost sm" onClick={onPassword}>Set a new password</button></div>}
      {!f.tls && !f.privateLink && <p className="notice small">Without TLS or a private line, passwords and messages cross the internet in the clear. Production refuses this partner.</p>}
    </FormDialog>
  );
}

function PasswordDialog({ partner, onClose, submit }: { partner: PartnerView; onClose: () => void; submit: (pw: string) => Promise<FormError> }) {
  const [pw, setPw] = useState("");
  return (
    <FormDialog eyebrow={partner.name} title="Set the SMPP password" verb="Save password" onClose={onClose}
      onSubmit={async () => (pw ? submit(pw) : "Enter the password the partner gave you.")}>
      <p className="small">It is sealed for the gateway and never shown again, here or anywhere. To change it, set a new one.</p>
      <div className="field"><label htmlFor="pp-pw">Password</label><PasswordInput id="pp-pw" name="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" /></div>
    </FormDialog>
  );
}

function PriceDialog({ partner, onClose, submit }: { partner: PartnerView; onClose: () => void;
  submit: (i: { country: string; network: string; class: string; costMilliMinor: number; startsAt?: string }) => Promise<FormError> }) {
  const [c, setC] = useState({ country: "NG", network: "*", class: "*", cost: "", startsAt: "" });
  const digits = minorDigits(partner.currency);
  const go = async () => {
    const v = Number(c.cost);
    if (!c.cost.trim() || !Number.isFinite(v) || v < 0) return `Enter what ${partner.name} charges for one part, in ${partner.currency}.`;
    // Stored in thousandths of the minor unit, so sub-kobo and sub-cent prices keep every digit.
    return submit({ country: c.country.trim().toUpperCase(), network: c.network.trim().toLowerCase(), class: c.class,
      costMilliMinor: Math.round(v * 10 ** digits * 1000), ...(c.startsAt ? { startsAt: new Date(c.startsAt).toISOString() } : {}) });
  };
  return (
    <FormDialog eyebrow={partner.name} title="Add a buying price" verb="Save price" onClose={onClose} onSubmit={go}>
      <p className="small">What this partner charges us for one part. Messages accepted before the start keep their old cost.</p>
      <div style={FIELDS_GRID}>
        <div className="field"><label htmlFor="pr-c">Country</label><input id="pr-c" name="country" className="input" maxLength={2} value={c.country} onChange={(e) => setC({ ...c, country: e.target.value })} /><small className="muted">Two letters, like NG.</small></div>
        <div className="field"><label htmlFor="pr-n">Network</label><input id="pr-n" name="network" className="input" spellCheck={false} value={c.network} onChange={(e) => setC({ ...c, network: e.target.value })} /><small className="muted">A network key like mtn, or * for all.</small></div>
        <div className="field"><label htmlFor="pr-k">Type of message</label><select id="pr-k" name="class" className="select" value={c.class} onChange={(e) => setC({ ...c, class: e.target.value })}>
          <option value="*">Every type</option><option value="otp">One-time codes</option><option value="transactional">Transactional</option><option value="marketing">Marketing</option></select></div>
        <div className="field"><label htmlFor="pr-v">Cost per part ({partner.currency})</label><input id="pr-v" name="costMilliMinor" className="input num" inputMode="decimal" value={c.cost} onChange={(e) => setC({ ...c, cost: e.target.value })} /></div>
        <div className="field"><label htmlFor="pr-s">Starts</label><input id="pr-s" name="startsAt" type="datetime-local" className="input" value={c.startsAt} onChange={(e) => setC({ ...c, startsAt: e.target.value })} /><small className="muted">Leave empty to start now.</small></div>
      </div>
    </FormDialog>
  );
}
