/**
 * Console test handsets (client): our SIMs, the test-text settings, and 7 days of results by partner and network, with
 * fakes first. The server checks every change and writes the audit entry; a handset's key is shown once, here.
 */
"use client";
import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import { ShownOnce } from "@/components/sms/ShownOnce";
import type { ProbeResult, ProbeSettings, TestHandset } from "@/products/messaging/messaging";
import { addTestHandset, changeTestHandset, setProbeSettings } from "../actions";

const n = (x: number) => x.toLocaleString("en-GB");
const when = (d: Date | null) => (d ? new Date(d).toISOString().slice(0, 16).replace("T", " ") : "never");

/** Renders the page. */
export function HandsetsView({ handsets, settings, results, tabs }: { handsets: TestHandset[]; settings: ProbeSettings; results: ProbeResult[]; tabs: ReactNode }) {
  const { run } = useRun();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState<string | null>(null);
  const fakes = results.reduce((a, r) => a + r.fake + r.wrongSender, 0);
  const sent = results.reduce((a, r) => a + r.sent, 0);
  async function change(id: string, i: { active?: boolean; newKey?: true }) {
    const r = await changeTestHandset({ id, ...i });
    if (r.ok && r.data?.key) setKey(r.data.key);
    return run(Promise.resolve(r));
  }
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">Test handsets</h1>
        <p className="lede">Our own SIMs get a short test text through every partner a few times a day. A partner that reports &quot;delivered&quot; for a text that never arrives is faking it.</p></div>
        <div className="ph-r"><button type="button" className="btn lime" onClick={() => setAdding(true)}>Add a handset</button></div></div>
      {tabs}
      <div className="kpis k4">
        <div className="kpi"><span className="eyebrow">Test texts</span><b>{settings.enabled ? "On" : "Off"}</b><span className="delta">every {settings.everyHours} h, up to {n(settings.dailyCap)} a day</span></div>
        <div className="kpi"><span className="eyebrow">Handsets</span><b>{n(handsets.filter((h) => h.active).length)}</b><span className="delta">switched on</span></div>
        <div className="kpi"><span className="eyebrow">Sent (7 days)</span><b>{n(sent)}</b></div>
        <div className="kpi"><span className="eyebrow">Fake reports (7 days)</span><b>{n(fakes)}</b><span className="delta">alert at {settings.alertFakes} a day</span></div>
      </div>
      <div className="row" style={{ gap: 8 }}><button type="button" className="btn ghost" onClick={() => setEditing(true)}>Change settings</button></div>

      <section className="panel" aria-labelledby="th-r"><div className="panel-h"><h2 className="h2" id="th-r">Results by partner and network</h2><span className="small muted">Last 7 days, fakes first</span></div>
        {results.length ? <div className="tbl-wrap" role="region" aria-label="Results" tabIndex={0}><table className="tbl"><thead><tr>
          <th>Partner</th><th>Network</th><th className="r">Sent</th><th className="r">Arrived</th><th className="r">Fake</th><th className="r wide-only">Other sender</th><th className="r">Lost</th><th className="r wide-only">Not sent</th></tr></thead><tbody>
          {results.map((r) => <tr key={`${r.partnerId}|${r.country}|${r.network}`}><td className="small">{r.partnerName}</td><td className="small">{r.network} · {r.country}</td>
            <td className="r num">{n(r.sent)}</td><td className="r num">{n(r.ok)}</td>
            <td className="r">{r.fake ? <span className="st bad num">{n(r.fake)}</span> : <span className="num">0</span>}{r.late ? <small className="muted"> +{n(r.late)} late</small> : null}</td>
            <td className="r wide-only">{r.wrongSender ? <span className="st bad num">{n(r.wrongSender)}</span> : <span className="num">0</span>}</td>
            <td className="r num">{n(r.lost)}</td><td className="r num wide-only">{n(r.notSent)}</td></tr>)}
        </tbody></table></div>
          : <div className="empty"><b className="h2">No test texts yet</b><span className="small">{handsets.length ? (settings.enabled ? "The first ones go out at the next check." : "Turn test texts on in the settings.") : "Add a handset, then turn test texts on."}</span></div>}
      </section>

      <section className="panel" aria-labelledby="th-h"><div className="panel-h"><h2 className="h2" id="th-h">Handsets</h2></div>
        {handsets.length ? <div className="list">{handsets.map((h) => (
          <div className="li" key={h.id}><span className="grow"><b className="small">{h.label}</b>
            <small><span className="num">+{h.msisdn}</span> · {h.network} · {h.country} · last heard from {when(h.lastSeenAt)}{h.verifiedAt ? "" : " · waiting for its first test text (one a day until then)"}{h.active ? "" : " · switched off"}</small></span>
            <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
              <button type="button" className="btn ghost sm" onClick={() => change(h.id, { newKey: true })} aria-label={`New key for ${h.label}`}>New key</button>
              <button type="button" className="btn ghost sm" onClick={() => change(h.id, { active: !h.active })} aria-label={`${h.active ? "Switch off" : "Switch on"} ${h.label}`}>{h.active ? "Switch off" : "Switch on"}</button></div></div>))}</div>
          : <div className="empty"><b className="h2">No handsets yet</b><span className="small">Put a SIM from each network in a spare phone with the forwarding app, then add it here.</span>
            <button type="button" className="btn ghost" onClick={() => setAdding(true)}>Add a handset</button></div>}
      </section>
      <p className="small muted">The forwarding app posts each text it receives to /api/sms/handsets with the handset&apos;s key in the x-handset-key header. Test texts cost us each partner&apos;s price; no business is charged.</p>

      {adding && <AddDialog onClose={() => setAdding(false)} submit={async (v) => {
        const r = await addTestHandset(v);
        if (r.ok && r.data) { setAdding(false); setKey(r.data.key); }
        return runForm(run, Promise.resolve(r), () => setAdding(false));
      }} />}
      {editing && <SettingsDialog s={settings} onClose={() => setEditing(false)} submit={(v) => runForm(run, setProbeSettings(v), () => setEditing(false))} />}
      {key && <ShownOnce title="Handset key" value={key} line="Paste it into the forwarding app on this handset. It won't be shown again." onClose={() => setKey(null)} />}
    </>
  );
}

function AddDialog({ onClose, submit }: { onClose: () => void; submit: (v: { label: string; number: string; country: string; network: string }) => Promise<FormError> }) {
  const [label, setLabel] = useState("");
  const [number, setNumber] = useState("");
  const [country, setCountry] = useState("NG");
  const [network, setNetwork] = useState("");
  const go = async (): Promise<FormError> => {
    if (label.trim().length < 2) return { error: "Give the handset a name you'll recognise.", field: "label" };
    if (!number.trim()) return { error: "Enter the SIM's number.", field: "number" };
    if (!network.trim()) return { error: "Enter the network's short name, for example mtn.", field: "network" };
    return submit({ label: label.trim(), number: number.trim(), country: country.trim(), network: network.trim() });
  };
  return (
    <FormDialog eyebrow="Test handsets" title="Add a handset" verb="Add handset" onClose={onClose} onSubmit={go}>
      <div className="field"><label htmlFor="ah-l">Name</label><input id="ah-l" name="label" className="input" maxLength={60} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="MTN SIM 1" /></div>
      <div className="field"><label htmlFor="ah-n">SIM number</label><input id="ah-n" name="number" className="input" inputMode="tel" maxLength={40} value={number} onChange={(e) => setNumber(e.target.value)} /></div>
      <div className="field"><label htmlFor="ah-c">Country code</label><input id="ah-c" name="country" className="input" maxLength={2} value={country} onChange={(e) => setCountry(e.target.value.toUpperCase())} /></div>
      <div className="field"><label htmlFor="ah-w">Network</label><input id="ah-w" name="network" className="input" maxLength={20} value={network} onChange={(e) => setNetwork(e.target.value)} placeholder="mtn" /></div>
    </FormDialog>
  );
}

function SettingsDialog({ s, onClose, submit }: { s: ProbeSettings; onClose: () => void; submit: (v: ProbeSettings) => Promise<FormError> }) {
  const [v, setV] = useState(s);
  const [names, setNames] = useState(s.senders.join(", "));
  const num = (k: keyof Omit<ProbeSettings, "enabled" | "senders">, label: string, min: number, max: number, hint: string) => (
    <div className="field"><label htmlFor={`ps-${k}`}>{label}</label>
      <input id={`ps-${k}`} name={k} type="number" className="input num" min={min} max={max} value={v[k]} onChange={(e) => setV({ ...v, [k]: Number(e.target.value) })} />
      <small className="muted">{hint}</small></div>);
  return (
    <FormDialog eyebrow="Test handsets" title="Test text settings" verb="Save settings" onClose={onClose} onSubmit={() => submit({ ...v, senders: names.split(",").map((x) => x.trim()).filter(Boolean) })}>
      <label className="check small"><input type="checkbox" name="enabled" checked={v.enabled} onChange={(e) => setV({ ...v, enabled: e.target.checked })} /> Send test texts</label>
      <div className="field"><label htmlFor="ps-senders">Sender names on test texts</label>
        <input id="ps-senders" name="senders" className="input" maxLength={70} value={names} onChange={(e) => setNames(e.target.value)} />
        <small className="muted">1 to 5, separated by commas. One is picked at random each time so partners can&apos;t spot our tests; use names the partners carry for us.</small></div>
      {num("everyHours", "Test each partner and network every (hours)", 1, 168, "1 to 168 hours.")}
      {num("dailyCap", "Most test texts a day", 1, 5000, "Each one costs us the partner's price.")}
      {num("waitMinutes", "Wait before a report counts as fake (minutes)", 5, 240, "How long a handset may take to get a text.")}
      {num("alertFakes", "Fakes in a day that raise an alert", 1, 50, "Per partner and network.")}
    </FormDialog>
  );
}
