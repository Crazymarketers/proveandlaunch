/**
 * Console country access and traffic spikes (client; migration 0114, IND-024, SMS pumping): the countries every
 * business may send to, the countries opened for one business, and the rule for the hourly spike alert. The server
 * checks every value again (platform.sms.manage); texts to other countries are refused before anything is charged.
 */
"use client";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { FIELDS_GRID, FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { TrafficGuard } from "@/products/messaging/messaging";
import { setBusinessCountry, setTrafficGuard } from "../actions";

const day = (d: Date) => new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

/** Renders both lists and the spike rule, with their forms. */
export function TrafficGuardView({ g }: { g: TrafficGuard }) {
  const { run } = useRun();
  const [rule, setRule] = useState(false);
  const [open, setOpen] = useState(false);
  return (
    <>
      <section className="panel" aria-labelledby="ca-h">
        <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
          <h2 className="h2" id="ca-h">Where businesses may send</h2>
          <button type="button" className="btn ghost sm" onClick={() => setRule(true)}>Change the rule</button></div>
        <p className="small muted">Every business may send to <b className="num">{g.openToAll.join(", ")}</b>. Anywhere else must be opened for the business below, so a new or stolen sign-in can&apos;t run up a bill abroad. We alert you when a business sends at least <span className="num">{g.spikeMin}</span> texts in an hour to one number range, and <span className="num">{g.spikeRatio}</span> times its usual hour there over the day before.</p>
      </section>
      <section className="panel" aria-labelledby="bo-h">
        <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
          <h2 className="h2" id="bo-h">Countries opened for one business</h2>
          <button type="button" className="btn ghost sm" onClick={() => setOpen(true)} disabled={!g.businesses.length}>Open a country</button></div>
        {g.opened.length ? <div className="list">{g.opened.map((o) => (
          <div className="li" key={`${o.tenantId}:${o.country}`}><span className="grow"><b className="small">{o.business} · <span className="num">{o.country}</span></b><small>{o.reason} · {day(o.openedAt)}</small></span>
            <button type="button" className="btn ghost sm" aria-label={`Close ${o.country} for ${o.business}`}
              onClick={() => run(setBusinessCountry({ tenantId: o.tenantId, country: o.country, open: false }))}>Close</button></div>))}</div>
          : <p className="small">No business sends beyond the countries open to everyone.</p>}
      </section>
      {rule && <RuleDialog g={g} onClose={() => setRule(false)} submit={(x) => runForm(run, setTrafficGuard(x), () => setRule(false))} />}
      {open && <OpenDialog g={g} onClose={() => setOpen(false)} submit={(x) => runForm(run, setBusinessCountry(x), () => setOpen(false))} />}
    </>
  );
}

function RuleDialog({ g, onClose, submit }: { g: TrafficGuard; onClose: () => void; submit: (x: { openToAll: string[]; spikeMin: number; spikeRatio: number; reason?: string }) => Promise<FormError> }) {
  const [countries, setCountries] = useState(g.openToAll.join(", "));
  const [min, setMin] = useState(String(g.spikeMin));
  const [ratio, setRatio] = useState(String(g.spikeRatio));
  const [reason, setReason] = useState("");
  const go = async () => {
    const list = countries.split(/[\s,]+/).map((c) => c.trim().toUpperCase()).filter(Boolean);
    if (!list.length || list.some((c) => !/^[A-Z]{2}$/.test(c))) return "Use two-letter country codes, like NG, GH.";
    return submit({ openToAll: list, spikeMin: Number(min), spikeRatio: Number(ratio), reason: reason.trim() || undefined });
  };
  return (
    <FormDialog eyebrow="Countries" title="Where businesses may send" verb="Save rule" onClose={onClose} onSubmit={go}>
      <div className="field"><label htmlFor="tg-c">Open to every business</label>
        <input id="tg-c" name="openToAll" className="input num" value={countries} onChange={(e) => setCountries(e.target.value)} />
        <small className="muted">Two-letter codes, separated by commas.</small></div>
      <div className="field"><label htmlFor="tg-r">Why (needed when you add a country)</label>
        <input id="tg-r" name="reason" className="input" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} /></div>
      <div style={FIELDS_GRID}>
        <div className="field"><label htmlFor="tg-m">Alert from (texts an hour)</label>
          <input id="tg-m" name="spikeMin" className="input num" inputMode="numeric" value={min} onChange={(e) => setMin(e.target.value.replace(/[^0-9]/g, ""))} /></div>
        <div className="field"><label htmlFor="tg-x">And times the usual hour</label>
          <input id="tg-x" name="spikeRatio" className="input num" inputMode="numeric" value={ratio} onChange={(e) => setRatio(e.target.value.replace(/[^0-9]/g, ""))} /></div>
      </div>
    </FormDialog>
  );
}

function OpenDialog({ g, onClose, submit }: { g: TrafficGuard; onClose: () => void; submit: (x: { tenantId: string; country: string; open: true; reason: string }) => Promise<FormError> }) {
  const [tenantId, setTenantId] = useState("");
  const [country, setCountry] = useState("");
  const [reason, setReason] = useState("");
  const go = async () => {
    if (!tenantId) return "Choose a business.";
    const c = country.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(c)) return "Use a two-letter country code, like GH.";
    if (reason.trim().length < 3) return "Say why, in a few words.";
    return submit({ tenantId, country: c, open: true, reason: reason.trim() });
  };
  return (
    <FormDialog eyebrow="Countries" title="Open a country for a business" verb="Open country" onClose={onClose} onSubmit={go}>
      <div className="field"><label htmlFor="oc-b">Business</label>
        <select id="oc-b" name="tenantId" className="input" value={tenantId} onChange={(e) => setTenantId(e.target.value)}>
          <option value="">Choose a business</option>
          {g.businesses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select></div>
      <div className="field"><label htmlFor="oc-c">Country</label><input id="oc-c" name="country" className="input" maxLength={2} value={country} onChange={(e) => setCountry(e.target.value)} /></div>
      <div className="field"><label htmlFor="oc-r">Why</label><input id="oc-r" name="reason" className="input" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
        <small className="muted">The business can see this reason. It can send there from its next text; a blocked country stays blocked.</small></div>
    </FormDialog>
  );
}
