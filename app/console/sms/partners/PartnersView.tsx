/**
 * Console SMS partners (client): the partner table and its forms. Passwords are typed once and never shown or sent
 * back; a new partner starts paused until its password is set, so nothing is sent through a half-made connection.
 * A partner is reached over SMPP or, for partners that only offer one, their HTTP API (migration 0107): the HTTP form
 * says where to post, how the key goes, which field holds what and how to read the partner's delivery reports.
 */
"use client";
import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FIELDS_GRID, FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import { PasswordInput } from "@/components/ui/PasswordInput";
import type { PartnerView } from "@/products/messaging/messaging";
import { publishPartnerPrice, savePartner, setPartnerPassword } from "../actions";
import { ago, minorDigits, n, pct } from "../format";

/** The HTTP settings as the form's text boxes. Status words and fixed fields are typed as "WORD=VALUE" lines. */
type HttpForm = { path: string; body: "json" | "form"; auth: "bearer" | "basic" | "header" | "body"; authName: string; to: string; from: string; text: string;
  number: "digits" | "plus"; reportUrl: string; ref: string; extra: string; id: string; reportList: string; reportId: string; reportStatus: string; reportError: string; states: string };
type Form = { partnerId?: string; kind: "smpp" | "http"; name: string; host: string; port: string; tls: boolean; privateLink: boolean; reportIdFormat: "same" | "dec_to_hex" | "hex_to_dec";
  systemId: string; binds: string; tps: string; windowSize: string; currency: string; status: PartnerView["status"]; http: HttpForm;
  licenceKind: Licence; licenceRef: string; licenceExpires: string };
type Licence = "unknown" | "network" | "domestic_aggregator" | "international_aggregator" | "other";
// Nigeria's 2025 framework: traffic from abroad reaches networks only through a licensed international aggregator.
const LICENCES: Record<Licence, string> = { unknown: "Not recorded yet", network: "Mobile network", domestic_aggregator: "Licensed aggregator (local traffic)",
  international_aggregator: "Licensed international A2P aggregator", other: "Other licence" };
const BLANK_HTTP: HttpForm = { path: "/", body: "json", auth: "bearer", authName: "", to: "to", from: "from", text: "text", number: "digits", reportUrl: "", ref: "",
  extra: "", id: "id", reportList: "", reportId: "id", reportStatus: "status", reportError: "", states: "DELIVERED=DELIVRD\nFAILED=UNDELIV\nEXPIRED=EXPIRED\nREJECTED=REJECTD" };
const BLANK: Form = { kind: "smpp", name: "", host: "", port: "2775", tls: true, privateLink: false, reportIdFormat: "same", systemId: "", binds: "1", tps: "10", windowSize: "10", currency: "NGN", status: "paused", http: BLANK_HTTP,
  licenceKind: "unknown", licenceRef: "", licenceExpires: "" };
const lines = (r: Record<string, string>) => Object.entries(r).map(([k, v]) => `${k}=${v}`).join("\n");
const toHttp = (h: PartnerView["httpProfile"]): HttpForm => !h ? BLANK_HTTP : ({ path: h.path, body: h.body, auth: h.auth, authName: h.auth_name ?? "", to: h.to, from: h.from,
  text: h.text, number: h.number, reportUrl: h.report_url ?? "", ref: h.ref ?? "", extra: lines(h.extra), id: h.id, reportList: h.report.list ?? "",
  reportId: h.report.id, reportStatus: h.report.status, reportError: h.report.error ?? "", states: lines(h.report.states) });
const toForm = (p: PartnerView): Form => ({ partnerId: p.id, kind: p.kind, name: p.name, host: p.host, port: String(p.port), tls: p.tls, privateLink: p.privateLink,
  reportIdFormat: p.reportIdFormat as Form["reportIdFormat"], systemId: p.systemId ?? "", binds: String(p.binds), tps: String(p.tps), windowSize: String(p.windowSize), currency: p.currency, status: p.status,
  http: toHttp(p.httpProfile), licenceKind: p.licenceKind as Licence, licenceRef: p.licenceRef ?? "", licenceExpires: p.licenceExpires ?? "" });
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
              <td><b className="small">{p.name}</b><small className="muted">{p.kind === "http" ? "HTTP API · " : ""}<span className="num">{p.host}:{p.port}</span> · {p.currency} · {p.tls ? "TLS" : p.privateLink ? "Private line" : "No TLS"}
                {p.licenceKind === "unknown" ? " · licence not recorded" : p.licenceExpires ? ` · licence to ${p.licenceExpires}` : ""}</small></td>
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
      {edit && <PartnerDialog form={edit} reportUrl={partners.find((y) => y.id === edit.partnerId)?.reportUrl ?? null} onClose={() => setEdit(null)} onPassword={edit.partnerId ? () => { const x = partners.find((y) => y.id === edit.partnerId); setEdit(null); if (x) setPw(x); } : undefined} submit={(f) => runForm(run, savePartner(numbers(f)), () => setEdit(null))} />}
      {pw && <PasswordDialog partner={pw} onClose={() => setPw(null)} submit={(password) => runForm(run, setPartnerPassword({ partnerId: pw.id, password }), () => setPw(null))} />}
      {price && <PriceDialog partner={price} onClose={() => setPrice(null)} submit={(i) => runForm(run, publishPartnerPrice({ partnerId: price.id, ...i }), () => setPrice(null))} />}
    </>
  );
}

/** "KEY=VALUE" lines as an object; blank lines skipped. */
function pairs(s: string): Record<string, string> {
  return Object.fromEntries(s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => [l.slice(0, l.indexOf("=") < 0 ? l.length : l.indexOf("=")).trim(), l.includes("=") ? l.slice(l.indexOf("=") + 1).trim() : ""]));
}

/** The HTTP form as the profile the server checks (products/messaging/messaging/http-partners.ts). Empty optional boxes are left out. */
function profile(h: HttpForm) {
  const opt = (v: string) => (v.trim() ? v.trim() : undefined);
  return { path: h.path.trim() || "/", body: h.body, auth: h.auth, auth_name: h.auth === "header" || h.auth === "body" ? opt(h.authName) : undefined,
    to: h.to.trim(), from: h.from.trim(), text: h.text.trim(), number: h.number, report_url: opt(h.reportUrl), ref: opt(h.ref), extra: pairs(h.extra), id: h.id.trim(),
    report: { list: opt(h.reportList), id: h.reportId.trim(), status: h.reportStatus.trim(), error: opt(h.reportError),
      states: Object.fromEntries(Object.entries(pairs(h.states)).map(([k, v]) => [k, v.toUpperCase()])) } };
}

/** The form's text boxes as the numbers the server checks. */
function numbers(f: Form) {
  const http = f.kind === "http";
  return { ...(f.partnerId ? { partnerId: f.partnerId } : {}), name: f.name.trim(), kind: f.kind, host: f.host.trim(), port: Number(f.port), tls: f.tls,
    privateLink: f.privateLink, reportIdFormat: f.reportIdFormat, systemId: f.systemId.trim(), binds: http ? 1 : Number(f.binds), tps: Number(f.tps),
    windowSize: Number(f.windowSize), currency: f.currency.trim().toUpperCase(), status: f.status, ...(http ? { httpProfile: profile(f.http) } : {}),
    licenceKind: f.licenceKind, ...(f.licenceRef.trim() ? { licenceRef: f.licenceRef.trim() } : {}), ...(f.licenceExpires ? { licenceExpires: f.licenceExpires } : {}) };
}

function PartnerDialog({ form, reportUrl, onClose, onPassword, submit }: { form: Form; reportUrl: string | null; onClose: () => void; onPassword?: () => void; submit: (f: Form) => Promise<FormError> }) {
  const [f, setF] = useState(form);
  const set = <K extends keyof Form>(k: K) => (v: Form[K]) => setF({ ...f, [k]: v });
  const setH = <K extends keyof HttpForm>(k: K) => (v: HttpForm[K]) => setF({ ...f, http: { ...f.http, [k]: v } });
  const http = f.kind === "http";
  const text = (k: keyof Form, label: string, hint?: string, mode?: "numeric") => (
    <div className="field"><label htmlFor={"pf-" + k}>{label}</label>
      <input id={"pf-" + k} name={k} className="input" inputMode={mode} autoComplete="off" spellCheck={false} value={String(f[k] ?? "")} onChange={(e) => set(k)(e.target.value as never)} />
      {hint && <small className="muted">{hint}</small>}</div>);
  const htext = (k: keyof HttpForm, label: string, hint?: string) => (
    <div className="field"><label htmlFor={"ph-" + k}>{label}</label>
      <input id={"ph-" + k} name={"http." + k} className="input num" autoComplete="off" spellCheck={false} value={f.http[k]} onChange={(e) => setH(k)(e.target.value as never)} />
      {hint && <small className="muted">{hint}</small>}</div>);
  const hselect = <K extends keyof HttpForm>(k: K, label: string, options: [HttpForm[K], string][]) => (
    <div className="field"><label htmlFor={"ph-" + k}>{label}</label>
      <select id={"ph-" + k} name={"http." + k} className="select" value={f.http[k]} onChange={(e) => setH(k)(e.target.value as HttpForm[K])}>
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>);
  return (
    <FormDialog eyebrow="SMS partner" title={form.partnerId ? `Change ${form.name}` : "Add a partner"} verb={form.partnerId ? "Save partner" : "Add partner"} wide onClose={onClose} onSubmit={() => submit(f)}>
      <div style={FIELDS_GRID}>
        {text("name", "Name", "Only the super admin sees it.")}
        <div className="field"><label htmlFor="pf-kind">How we connect</label>
          <select id="pf-kind" name="kind" className="select" value={f.kind} disabled={!!form.partnerId}
            onChange={(e) => { const k = e.target.value as Form["kind"]; setF({ ...f, kind: k, port: k === "http" ? "443" : "2775", tls: true }); }}>
            <option value="smpp">SMPP</option><option value="http">HTTP API (the partner has no SMPP)</option></select>
          {form.partnerId && <small className="muted">Fixed once added.</small>}</div>
        {text("systemId", http ? "Account or username" : "SMPP system id", http ? "Only if the partner's API asks for one (Basic sign-in, or {system_id} in the path)." : "Up to 15 characters, as the partner gave it.")}
        {text("host", "Host", "Name or IPv4 address, without the port.")}
        {text("port", "Port", http ? "443, or the partner's own port of 1024 or above." : "1024 or above.", "numeric")}
        {!http && text("binds", "Connections", "1 to 20.", "numeric")}
        {text("tps", "Messages a second", "The partner's limit, 1 to 5,000.", "numeric")}
        {text("windowSize", http ? "Requests at once" : "Window", http ? "Requests waiting for the partner's answer at once, 1 to 500." : "Messages waiting for an answer at once, 1 to 500.", "numeric")}
        {text("currency", "Currency it bills in", "Three letters, like NGN.")}
        <div className="field"><label htmlFor="pf-rid">Delivery report ids</label>
          <select id="pf-rid" name="reportIdFormat" className="select" value={f.reportIdFormat} onChange={(e) => set("reportIdFormat")(e.target.value as Form["reportIdFormat"])}>
            <option value="same">Same as on sending</option><option value="dec_to_hex">Sent in decimal, reported in hex</option><option value="hex_to_dec">Sent in hex, reported in decimal</option></select>
          <small className="muted">Ask the partner; most use the same id.</small></div>
      </div>
      {http && <fieldset className="stack s12"><legend className="h2">Sending to its HTTP API</legend>
        <div style={FIELDS_GRID}>
          {htext("path", "Path", "Where messages are posted, like /api/sms/send. No secrets in it.")}
          {hselect("body", "Body", [["json", "JSON"], ["form", "Form fields"]])}
          {hselect("auth", "How the key goes", [["bearer", "Authorization: Bearer"], ["basic", "Basic (account and key)"], ["header", "A header of its own"], ["body", "A field in the body"]])}
          {(f.http.auth === "header" || f.http.auth === "body") && htext("authName", f.http.auth === "header" ? "Header name" : "Field name", f.http.auth === "header" ? "Like X-API-Key." : "Like api_key.")}
          {htext("to", "Number field")}
          {hselect("number", "Number written as", [["digits", "2348031234567"], ["plus", "+2348031234567"]])}
          {htext("from", "Sender field")}
          {htext("text", "Text field")}
          {htext("id", "Message id in its answer", "A field or path, like message_id or messages.0.id.")}
          {htext("reportUrl", "Report address field", "Only if the partner takes our report address with each message.")}
          {htext("ref", "Our reference field", "Optional.")}
        </div>
        <div className="field"><label htmlFor="ph-extra">Fixed fields</label>
          <textarea id="ph-extra" name="http.extra" className="input num" rows={2} spellCheck={false} value={f.http.extra} onChange={(e) => setH("extra")(e.target.value)} />
          <small className="muted">One per line as name=value, like type=plain. Sent with every message.</small></div>
      </fieldset>}
      {http && <fieldset className="stack s12"><legend className="h2">Its delivery reports</legend>
        {/* The address has a secret in it: only the super admin sees it, to give to this partner alone. */}
        {form.partnerId && (reportUrl
          ? <div className="field"><label htmlFor="ph-rurl">Report address to give the partner</label>
              <input id="ph-rurl" className="input num" readOnly value={reportUrl} onFocus={(e) => e.currentTarget.select()} />
              <small className="muted">Keep it private: anyone with it can report for this partner&apos;s messages.</small></div>
          : <p className="small muted">The report address appears here once the gateway&apos;s public address is set (SMS_GATEWAY_PUBLIC_URL).</p>)}
        <div style={FIELDS_GRID}>
          {htext("reportList", "List of reports", "Only if reports come inside a field, like results.")}
          {htext("reportId", "Message id field")}
          {htext("reportStatus", "Status field")}
          {htext("reportError", "Error code field", "Optional.")}
        </div>
        <div className="field"><label htmlFor="ph-states">Status words</label>
          <textarea id="ph-states" name="http.states" className="input num" rows={4} spellCheck={false} value={f.http.states} onChange={(e) => setH("states")(e.target.value)} />
          <small className="muted">One per line: the partner&apos;s word = DELIVRD, UNDELIV, EXPIRED, REJECTD, DELETED or UNKNOWN. Words not listed count as still on the way.</small></div>
      </fieldset>}
      <fieldset className="field"><legend className="small">Licence</legend>
        <div style={FIELDS_GRID}>
          <div className="field"><label htmlFor="pf-lk">Licence held</label>
            <select id="pf-lk" name="licenceKind" className="select" value={f.licenceKind} onChange={(e) => set("licenceKind")(e.target.value as Licence)}>
              {(Object.keys(LICENCES) as Licence[]).map((k) => <option key={k} value={k}>{LICENCES[k]}</option>)}</select></div>
          <div className="field"><label htmlFor="pf-lr">Licence number (optional)</label>
            <input id="pf-lr" name="licenceRef" className="input" maxLength={100} value={f.licenceRef} onChange={(e) => set("licenceRef")(e.target.value)} /></div>
          <div className="field"><label htmlFor="pf-le">Runs out on (optional)</label>
            <input id="pf-le" name="licenceExpires" type="date" className="input" value={f.licenceExpires} onChange={(e) => set("licenceExpires")(e.target.value)} />
            <small className="muted">We alert you 30 days before.</small></div>
        </div></fieldset>
      <label className="check small"><input type="checkbox" checked={f.tls} onChange={(e) => set("tls")(e.target.checked)} /> Connect with TLS</label>
      <label className="check small"><input type="checkbox" checked={f.privateLink} onChange={(e) => set("privateLink")(e.target.checked)} /> Reached over a private line or VPN</label>
      {onPassword && <div className="row" style={{ gap: 12, flexWrap: "wrap" }}><span className="small">{http ? "The API key is never shown. To change it, set a new one." : "The password is never shown. To change it, set a new one."}</span>
        <button type="button" className="btn ghost sm" onClick={onPassword}>{http ? "Set a new API key" : "Set a new password"}</button></div>}
      {!f.tls && !f.privateLink && <p className="notice small">Without TLS or a private line, passwords and messages cross the internet in the clear. Production refuses this partner.</p>}
    </FormDialog>
  );
}

function PasswordDialog({ partner, onClose, submit }: { partner: PartnerView; onClose: () => void; submit: (pw: string) => Promise<FormError> }) {
  const [pw, setPw] = useState("");
  return (
    <FormDialog eyebrow={partner.name} title={partner.kind === "http" ? "Set the API key" : "Set the SMPP password"} verb={partner.kind === "http" ? "Save key" : "Save password"} onClose={onClose}
      onSubmit={async () => (pw ? submit(pw) : partner.kind === "http" ? "Enter the API key the partner gave you." : "Enter the password the partner gave you.")}>
      <p className="small">It is sealed for the gateway and never shown again, here or anywhere. To change it, set a new one.</p>
      <div className="field"><label htmlFor="pp-pw">{partner.kind === "http" ? "API key" : "Password"}</label><PasswordInput id="pp-pw" name="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" /></div>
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
