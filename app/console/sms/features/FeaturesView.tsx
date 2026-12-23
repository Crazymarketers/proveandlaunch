/**
 * Console SMS feature switches (client): every business with SMS, what is switched off for it, and a dialog to change
 * that with a note. The server checks the permission, needs the note when something goes off, and writes the change to
 * the platform's audit log and the business's own.
 */
"use client";
import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { BusinessFeatures, SmsFeature } from "@/products/messaging/messaging";
import { setBusinessFeatures } from "../actions";

// The same list and words as products/messaging/messaging/features.ts (that file is server-only).
const FEATURES: [SmsFeature, string][] = [
  ["web", "Send campaigns from the site"], ["api", "HTTP API (keys stop at once)"], ["smpp", "SMPP (binds stop at once)"],
  ["address_book", "Address book"], ["repeats", "Repeat sends"], ["scheduling", "Scheduled sends from the site"], ["webhooks", "Delivery report webhook"],
  ["exports", "Report and wallet downloads"], ["top_up", "Top up on the site"],
];
const LABEL = Object.fromEntries(FEATURES) as Record<SmsFeature, string>;

/** Renders the page. */
export function FeaturesView({ rows, tabs }: { rows: BusinessFeatures[]; tabs: ReactNode }) {
  const { run } = useRun();
  const [q, setQ] = useState("");
  const [editing, setEditing] = useState<BusinessFeatures | null>(null);
  const shown = rows.filter((r) => r.name.toLowerCase().includes(q.trim().toLowerCase()));
  const limited = rows.filter((r) => r.off.length);
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">Feature switches</h1>
        <p className="lede">Switch single SMS features off for one business. Everything is on unless you switch it off.</p></div></div>
      {tabs}
      <div className="kpis k4">
        <div className="kpi"><span className="eyebrow">Businesses with SMS</span><b>{rows.length.toLocaleString("en-GB")}</b><span className="delta">listed below</span></div>
        <div className="kpi"><span className="eyebrow">With something off</span><b>{limited.length.toLocaleString("en-GB")}</b><span className="delta">{limited.length ? "see the notes" : "all features on"}</span></div>
      </div>
      <section className="panel" aria-labelledby="fs-h"><div className="panel-h"><h2 className="h2" id="fs-h">Businesses</h2>
        <div className="field" style={{ margin: 0 }}><label htmlFor="fs-q" className="sr-only">Find a business</label>
          <input id="fs-q" className="input" placeholder="Find a business" value={q} onChange={(e) => setQ(e.target.value)} /></div></div>
        {shown.length ? <div className="list">{shown.map((r) => <div className="li" key={r.tenantId}><span className="grow">
          <b className="small">{r.name} {r.off.length ? <span className="st warn">{r.off.length} off</span> : <span className="st ok">All on</span>}</b>
          {r.off.length > 0 && <small>Off: {r.off.map((f) => LABEL[f]).join(", ")}{r.note ? ` · “${r.note}”` : ""}</small>}</span>
          <button type="button" className="btn ghost sm" onClick={() => setEditing(r)} aria-label={`Change features for ${r.name}`}>Change</button></div>)}</div>
          : <section className="pad empty"><span className="small">{rows.length ? "No business matches that name." : "No business has SMS yet."}</span></section>}
      </section>
      {editing && <Edit row={editing} onClose={() => setEditing(null)} submit={(off, note) => runForm(run, setBusinessFeatures({ tenantId: editing.tenantId, off, note }), () => setEditing(null))} />}
    </>
  );
}

function Edit({ row, onClose, submit }: { row: BusinessFeatures; onClose: () => void; submit: (off: SmsFeature[], note: string) => Promise<FormError> }) {
  const [off, setOff] = useState<SmsFeature[]>(row.off);
  const [note, setNote] = useState(row.note ?? "");
  const toggle = (f: SmsFeature, on: boolean) => setOff(on ? off.filter((x) => x !== f) : [...off, f]);
  return (
    <FormDialog eyebrow="Feature switches" title={row.name} verb="Save switches" wide onClose={onClose} onSubmit={() => submit(off, note.trim())}>
      <fieldset className="stack s8" style={{ border: 0, padding: 0 }}><legend className="small">Ticked features are on.</legend>
        {FEATURES.map(([f, label]) => <label key={f} className="check small"><input type="checkbox" checked={!off.includes(f)} onChange={(e) => toggle(f, e.target.checked)} /> {label}</label>)}
      </fieldset>
      <div className="field"><label htmlFor="fe-n">Why (the business doesn’t see this)</label><input id="fe-n" name="note" className="input" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
        <small className="muted">Needed when you switch something off.</small></div>
    </FormDialog>
  );
}
