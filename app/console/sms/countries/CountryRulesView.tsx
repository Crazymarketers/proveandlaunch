/**
 * Console country rules (client), under Replies by country (migration 0108, industry rules IND-019 and IND-021):
 * each country's promotion hours in its own time, and the countries we don't send to. The server checks every value
 * again; the gateway picks changes up within a minute.
 */
"use client";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { FIELDS_GRID, FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { BlockedCountry, PromoHours } from "@/products/messaging/messaging";
import { setCountryBlocked, setPromoHours } from "../actions";

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
type Day = { open: boolean; opens: string; closes: string };
const summary = (h: PromoHours) => DAYS.map((d, i) => {
  const x = h.days.find((y) => y.day === i + 1);
  return `${d} ${x ? `${x.opens}–${x.closes}` : "closed"}`;
}).join(" · ");

/** Renders promotion hours and blocked countries, with their forms. */
export function CountryRulesView({ hours, blocked }: { hours: PromoHours[]; blocked: BlockedCountry[] }) {
  const { run } = useRun();
  const [edit, setEdit] = useState<{ h: PromoHours; isNew: boolean } | null>(null);
  const [block, setBlock] = useState(false);
  return (
    <>
      <section className="panel" aria-labelledby="ph-h">
        <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
          <h2 className="h2" id="ph-h">Promotion hours</h2>
          <button type="button" className="btn ghost sm" onClick={() => setEdit({ h: { country: "", zone: "", days: [] }, isNew: true })}>Set hours for a country</button></div>
        <p className="small muted">Marketing texts accepted outside these hours wait for the next opening time. Alerts and codes are never held. A country not listed has no hours.</p>
        {hours.length ? <div className="list">{hours.map((h) => (
          <div className="li" key={h.country}><span className="grow"><b className="small"><span className="num">{h.country}</span> · {h.zone}</b><small>{summary(h)}</small></span>
            <button type="button" className="btn ghost sm" onClick={() => setEdit({ h, isNew: false })} aria-label={`Change promotion hours for ${h.country}`}>Change</button></div>))}</div>
          : <p className="small">No country has promotion hours, so marketing goes at once everywhere.</p>}
      </section>
      <section className="panel" aria-labelledby="bc-h">
        <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
          <h2 className="h2" id="bc-h">Countries we don&apos;t send to</h2>
          <button type="button" className="btn ghost sm" onClick={() => setBlock(true)}>Block a country</button></div>
        <p className="small muted">Texts to these countries are refused before anything is charged.</p>
        {blocked.length ? <div className="list">{blocked.map((b) => (
          <div className="li" key={b.country}><span className="grow"><b className="small num">{b.country}</b><small>{b.reason}</small></span>
            <button type="button" className="btn ghost sm" aria-label={`Open ${b.country} for texts`}
              onClick={() => run(setCountryBlocked({ country: b.country, blocked: false }))}>Open</button></div>))}</div>
          : <p className="small">Every country with a price and a route can be texted.</p>}
      </section>
      {edit && <HoursDialog start={edit.h} isNew={edit.isNew} onClose={() => setEdit(null)} submit={(x) => runForm(run, setPromoHours(x), () => setEdit(null))} />}
      {block && <BlockDialog onClose={() => setBlock(false)} submit={(x) => runForm(run, setCountryBlocked(x), () => setBlock(false))} />}
    </>
  );
}

function HoursDialog({ start, isNew, onClose, submit }: { start: PromoHours; isNew: boolean; onClose: () => void; submit: (h: PromoHours) => Promise<FormError> }) {
  const [country, setCountry] = useState(start.country);
  const [zone, setZone] = useState(start.zone);
  const [days, setDays] = useState<Day[]>(DAYS.map((_, i) => {
    const x = start.days.find((y) => y.day === i + 1);
    return x ? { open: true, opens: x.opens, closes: x.closes } : { open: false, opens: "08:00", closes: "20:00" };
  }));
  const setDay = (i: number, d: Partial<Day>) => setDays(days.map((x, j) => (j === i ? { ...x, ...d } : x)));
  const go = async () => {
    const c = country.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(c)) return "Use a two-letter country code, like NG.";
    const open = days.map((d, i) => ({ ...d, day: i + 1 })).filter((d) => d.open);
    if (open.some((d) => d.closes <= d.opens)) return "Each closing time must be after its opening time.";
    if (open.length && !zone.trim()) return "Give the country's time zone, like Africa/Lagos.";
    return submit({ country: c, zone: zone.trim(), days: open.map(({ day, opens, closes }) => ({ day, opens, closes })) });
  };
  return (
    <FormDialog eyebrow="Promotion hours" title={isNew ? "Set hours for a country" : `Promotion hours in ${start.country}`} verb="Save hours" onClose={onClose} onSubmit={go}>
      <div style={FIELDS_GRID}>
        {isNew && <div className="field"><label htmlFor="ph-c">Country</label><input id="ph-c" name="country" className="input" maxLength={2} value={country} onChange={(e) => setCountry(e.target.value)} /><small className="muted">Two letters, like ZA.</small></div>}
        <div className="field"><label htmlFor="ph-z">Time zone</label><input id="ph-z" name="zone" className="input" maxLength={60} value={zone} onChange={(e) => setZone(e.target.value)} /><small className="muted">Like Africa/Lagos.</small></div>
      </div>
      {DAYS.map((d, i) => (
        <div className="row" key={d} style={{ gap: 12, flexWrap: "wrap", alignItems: "center" }}>
          <label className="check small" style={{ minWidth: 90 }}><input type="checkbox" checked={days[i].open} onChange={(e) => setDay(i, { open: e.target.checked })} /> {d}</label>
          <label className="sr-only" htmlFor={`ph-o${i}`}>{d} opens</label>
          <input id={`ph-o${i}`} type="time" className="input num" value={days[i].opens} disabled={!days[i].open} onChange={(e) => setDay(i, { opens: e.target.value })} />
          <span className="small">to</span>
          <label className="sr-only" htmlFor={`ph-c${i}`}>{d} closes</label>
          <input id={`ph-c${i}`} type="time" className="input num" value={days[i].closes} disabled={!days[i].open} onChange={(e) => setDay(i, { closes: e.target.value })} />
        </div>))}
      <p className="small muted">Untick every day to remove the hours, so promotions go at once there.</p>
    </FormDialog>
  );
}

function BlockDialog({ onClose, submit }: { onClose: () => void; submit: (b: { country: string; blocked: true; reason: string }) => Promise<FormError> }) {
  const [country, setCountry] = useState("");
  const [reason, setReason] = useState("");
  const go = async () => {
    const c = country.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(c)) return "Use a two-letter country code, like US.";
    if (reason.trim().length < 3) return "Say why, in a few words.";
    return submit({ country: c, blocked: true, reason: reason.trim() });
  };
  return (
    <FormDialog eyebrow="Countries" title="Block a country" verb="Block country" onClose={onClose} onSubmit={go}>
      <div className="field"><label htmlFor="bc-c">Country</label><input id="bc-c" name="country" className="input" maxLength={2} value={country} onChange={(e) => setCountry(e.target.value)} /></div>
      <div className="field"><label htmlFor="bc-r">Why</label><input id="bc-r" name="reason" className="input" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
        <small className="muted">Businesses never see this. Texts there are refused before anything is charged.</small></div>
    </FormDialog>
  );
}
