/**
 * Console voice SMS (client): prices by calling code with the forms to set or remove one, and the last 30 days of
 * voice sends per business. The server checks every change and writes the audit entry; this file only gathers input.
 */
"use client";
import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm } from "@/components/console/FormDialog";
import type { VoicePrice } from "@/products/messaging/messaging";
import { deleteVoicePrice, saveVoicePrice } from "../actions";

type Traffic = { tenantId: string; name: string; sends: number; calls: number; answered: number; credits: number };
const n = (x: number) => x.toLocaleString("en-GB");
const cr = (ucr: number) => (ucr / 1_000_000).toLocaleString("en-GB", { maximumFractionDigits: 4 });

/** Renders the prices and the traffic table. */
export function VoiceConsole({ prices, traffic, tabs }: { prices: VoicePrice[]; traffic: Traffic[]; tabs: ReactNode }) {
  const { run } = useRun();
  const [editing, setEditing] = useState<VoicePrice | "new" | null>(null);
  const [removing, setRemoving] = useState<VoicePrice | null>(null);
  const calls = traffic.reduce((s, r) => s + r.calls, 0);
  const answered = traffic.reduce((s, r) => s + r.answered, 0);
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">Voice SMS</h1>
        <p className="lede">What a business pays for each 30 seconds of a recorded or read-out call, by calling code. Numbers with no price can&apos;t be called.</p></div>
        <div className="ph-r"><button type="button" className="btn lime" onClick={() => setEditing("new")}>Add a price</button></div></div>
      {tabs}
      <div className="kpis k4">
        <div className="kpi"><span className="eyebrow">Prices</span><b>{n(prices.length)}</b><span className="delta">calling codes</span></div>
        <div className="kpi"><span className="eyebrow">Businesses (30 days)</span><b>{n(traffic.length)}</b><span className="delta">sent by voice</span></div>
        <div className="kpi"><span className="eyebrow">Calls (30 days)</span><b>{n(calls)}</b><span className="delta">{calls ? `${((answered / calls) * 100).toFixed(1)}% answered` : "none yet"}</span></div>
        <div className="kpi"><span className="eyebrow">Credits (30 days)</span><b>{n(traffic.reduce((s, r) => s + r.credits, 0))}</b><span className="delta">charged at start</span></div>
      </div>

      <section className="panel" aria-labelledby="vp-h"><div className="panel-h"><h2 className="h2" id="vp-h">Prices per 30 seconds</h2></div>
        {prices.length ? <div className="list">{prices.map((p) => (
          <div className="li" key={p.prefix}><span className="grow"><b className="small">{p.label}</b><small className="num">+{p.prefix} · {cr(p.priceUcrPer30s)} credits</small></span>
            <button type="button" className="btn ghost sm" onClick={() => setEditing(p)} aria-label={`Change the price for ${p.label}`}>Change</button>
            <button type="button" className="btn ghost sm" onClick={() => setRemoving(p)} aria-label={`Remove the price for ${p.label}`}>Remove</button></div>))}</div>
          : <div className="empty pad"><h3 className="h3">No voice prices yet</h3><span className="small">Businesses can&apos;t start a voice send until the numbers they call have a price. Start with 234 for Nigeria.</span>
            <button type="button" className="btn ghost" onClick={() => setEditing("new")}>Add a price</button></div>}
      </section>

      <section className="panel" aria-labelledby="vt-h"><div className="panel-h"><h2 className="h2" id="vt-h">Voice sends, last 30 days</h2></div>
        {traffic.length ? <div className="tbl-wrap" role="region" aria-labelledby="vt-h" tabIndex={0}><table className="tbl"><thead><tr>
          <th>Business</th><th className="r">Sends</th><th className="r">Calls</th><th className="r">Answered</th><th className="r">Credits</th></tr></thead><tbody>
          {traffic.map((r) => <tr key={r.tenantId}><td>{r.name}</td><td className="r num">{n(r.sends)}</td><td className="r num">{n(r.calls)}</td>
            <td className="r num">{n(r.answered)}</td><td className="r num">{n(r.credits)}</td></tr>)}
        </tbody></table></div> : <p className="small muted pad">No business has sent by voice in the last 30 days.</p>}
      </section>
      <p className="small muted">Calls go out between 08:00 and 20:00 Lagos time, to people not on the opt-out list. A call is charged when the send starts, whether or not it is answered; you can refund by hand from Wallet &amp; promos.</p>

      {editing && <PriceDialog price={editing === "new" ? null : editing} onClose={() => setEditing(null)}
        submit={(v) => runForm(run, saveVoicePrice(v), () => setEditing(null))} />}
      {removing && <FormDialog eyebrow="Voice SMS" title={`Remove the price for ${removing.label}?`} verb="Remove price" danger onClose={() => setRemoving(null)}
        onSubmit={() => runForm(run, deleteVoicePrice({ prefix: removing.prefix }), () => setRemoving(null))}>
        <p className="small">Draft sends to these numbers can&apos;t start until they have a price again. Sends already started aren&apos;t affected.</p>
      </FormDialog>}
    </>
  );
}

function PriceDialog({ price, onClose, submit }: { price: VoicePrice | null; onClose: () => void;
  submit: (v: { prefix: string; label: string; credits: number }) => ReturnType<typeof runForm> }) {
  const [prefix, setPrefix] = useState(price?.prefix ?? "");
  const [label, setLabel] = useState(price?.label ?? "");
  const [credits, setCredits] = useState(price ? String(price.priceUcrPer30s / 1_000_000) : "");
  return (
    <FormDialog eyebrow="Voice SMS" title={price ? `Change the price for ${price.label}` : "Add a price"} verb="Save price" onClose={onClose}
      onSubmit={() => submit({ prefix: prefix.trim(), label: label.trim(), credits: Number(credits) })}>
      <div className="field"><label htmlFor="vp-p">Calling code</label>
        <input id="vp-p" name="prefix" className="input num" inputMode="numeric" maxLength={6} value={prefix} readOnly={!!price} onChange={(e) => setPrefix(e.target.value)} autoFocus={!price} />
        <small className="muted">Digits only, no plus: 234 for Nigeria. A longer code (like 2348) wins over a shorter one for the numbers it covers.</small></div>
      <div className="field"><label htmlFor="vp-l">Name</label>
        <input id="vp-l" name="label" className="input" maxLength={60} value={label} onChange={(e) => setLabel(e.target.value)} /></div>
      <div className="field"><label htmlFor="vp-c">Credits per 30 seconds</label>
        <input id="vp-c" name="credits" className="input num" inputMode="decimal" value={credits} onChange={(e) => setCredits(e.target.value)} autoFocus={!!price} />
        <small className="muted">A 45-second message costs two blocks. New sends use the new price; started ones keep theirs.</small></div>
    </FormDialog>
  );
}
