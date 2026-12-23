/**
 * Console number lookups (client): on or off, the daily cap, and how many numbers moved network, by from and to. The
 * server checks the change and writes the audit entry. No number is ever shown here.
 */
"use client";
import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { LookupConsole, LookupSettings } from "@/products/messaging/messaging";
import { setLookupSettings } from "../actions";

const n = (x: number) => x.toLocaleString("en-GB");

/** Renders the page. */
export function LookupsView({ settings, today, kept, moved, unknown, moves, tabs }: LookupConsole & { tabs: ReactNode }) {
  const { run } = useRun();
  const [editing, setEditing] = useState(false);
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">Number lookups</h1>
        <p className="lede">People keep their number when they change network. We look up the numbers waiting in campaigns and send the moved ones down their real network&apos;s route. Businesses still pay the price for the number&apos;s prefix.</p></div>
        <div className="ph-r"><button type="button" className="btn lime" onClick={() => setEditing(true)}>Change settings</button></div></div>
      {tabs}
      <div className="kpis k4">
        <div className="kpi"><span className="eyebrow">Lookups</span><b>{settings.enabled ? "On" : "Off"}</b><span className="delta">{settings.countries.join(", ")}, up to {n(settings.dailyCap)} a day</span></div>
        <div className="kpi"><span className="eyebrow">Today</span><b>{n(today)}</b><span className="delta">numbers looked up (UTC day)</span></div>
        <div className="kpi"><span className="eyebrow">Moved network</span><b>{n(moved)}</b><span className="delta">of {n(kept)} kept {settings.keepDays} days</span></div>
        <div className="kpi"><span className="eyebrow">No answer</span><b>{n(unknown)}</b><span className="delta">routed by prefix</span></div>
      </div>
      <section className="panel" aria-labelledby="lk-m"><div className="panel-h"><h2 className="h2" id="lk-m">Where moved numbers went</h2><span className="small muted">From the prefix&apos;s network to the real one</span></div>
        {moves.length ? <div className="tbl-wrap" role="region" aria-label="Moves" tabIndex={0}><table className="tbl"><thead><tr>
          <th>Country</th><th>From</th><th>To</th><th className="r">Numbers</th></tr></thead><tbody>
          {moves.map((m) => <tr key={`${m.country}|${m.from}|${m.to}`}><td className="small">{m.country}</td><td className="small">{m.from}</td><td className="small">{m.to}</td><td className="r num">{n(m.numbers)}</td></tr>)}
        </tbody></table></div>
          : <div className="empty"><b className="h2">No moved numbers yet</b><span className="small">{settings.enabled ? "Numbers in running campaigns are looked up at each check." : "Turn lookups on once a lookup partner is switched on in Console → Integrations."}</span></div>}
      </section>
      <p className="small muted">Each lookup costs us the partner&apos;s price; no business is charged. With no lookup partner switched on, numbers keep going by their prefix and you get one alert a day.</p>
      {editing && <SettingsDialog s={settings} onClose={() => setEditing(false)} submit={(v) => runForm(run, setLookupSettings(v), () => setEditing(false))} />}
    </>
  );
}

function SettingsDialog({ s, onClose, submit }: { s: LookupSettings; onClose: () => void; submit: (v: LookupSettings) => Promise<FormError> }) {
  const [v, setV] = useState(s);
  const [countries, setCountries] = useState(s.countries.join(", "));
  return (
    <FormDialog eyebrow="Number lookups" title="Lookup settings" verb="Save settings" onClose={onClose}
      onSubmit={() => submit({ ...v, countries: countries.split(",").map((x) => x.trim().toUpperCase()).filter(Boolean) })}>
      <label className="check small"><input type="checkbox" name="enabled" checked={v.enabled} onChange={(e) => setV({ ...v, enabled: e.target.checked })} /> Look up numbers waiting in campaigns</label>
      <div className="field"><label htmlFor="lk-c">Countries</label>
        <input id="lk-c" name="countries" className="input" maxLength={200} value={countries} onChange={(e) => setCountries(e.target.value)} />
        <small className="muted">Two-letter codes separated by commas. Where numbers move and network prices differ, for example NG.</small></div>
      <div className="field"><label htmlFor="lk-d">Most lookups a day</label>
        <input id="lk-d" name="dailyCap" type="number" className="input num" min={1} max={1000000} value={v.dailyCap} onChange={(e) => setV({ ...v, dailyCap: Number(e.target.value) })} />
        <small className="muted">Each one costs us the partner&apos;s price.</small></div>
      <div className="field"><label htmlFor="lk-k">Keep each answer (days)</label>
        <input id="lk-k" name="keepDays" type="number" className="input num" min={1} max={30} value={v.keepDays} onChange={(e) => setV({ ...v, keepDays: Number(e.target.value) })} />
        <small className="muted">1 to 30 days. Numbers rarely move twice in a month.</small></div>
    </FormDialog>
  );
}
