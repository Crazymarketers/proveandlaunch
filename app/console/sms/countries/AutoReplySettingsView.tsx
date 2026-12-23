/**
 * Console switch for the automatic answers to HELP and STOP (client; migration 0109, findings S-363 and S-364): on or
 * off for every business, and the platform's daily total. The server checks platform.sms.manage and the values again.
 */
"use client";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { AutoReplySettings } from "@/products/messaging/messaging";
import { setAutoReplySettings } from "../actions";

/** The panel and its dialog. */
export function AutoReplySettingsView({ s }: { s: AutoReplySettings }) {
  const { run } = useRun();
  const [editing, setEditing] = useState(false);
  return (
    <section className="panel" aria-labelledby="ars-h">
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
        <h2 className="h2" id="ars-h">Answers to HELP and STOP</h2>
        <button type="button" className="btn ghost sm" onClick={() => setEditing(true)}>Change limits</button></div>
      <p className="small muted">{s.enabled
        ? <>Sent where a country above answers STOP and HELP, free to the business, at most once a day per person and <span className="num">{s.dailyCap}</span> a day in all. <span className="num">{s.answeredToday}</span> in the last 24 hours.</>
        : <>Off for every business. <span className="num">{s.answeredToday}</span> went in the last 24 hours.</>}</p>
      {editing && <Dialog s={s} onClose={() => setEditing(false)} submit={(x) => runForm(run, setAutoReplySettings(x), () => setEditing(false))} />}
    </section>
  );
}

function Dialog({ s, onClose, submit }: { s: AutoReplySettings; onClose: () => void; submit: (x: { enabled: boolean; dailyCap: number }) => Promise<FormError> }) {
  const [enabled, setEnabled] = useState(s.enabled);
  const [cap, setCap] = useState(String(s.dailyCap));
  return (
    <FormDialog eyebrow="Countries" title="Answers to HELP and STOP" verb="Save limits" onClose={onClose} onSubmit={() => submit({ enabled, dailyCap: Number(cap || 0) })}>
      <label className="check small"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Send answers</label>
      <div className="field"><label htmlFor="ars-c">Most answers a day, for all businesses</label>
        <input id="ars-c" name="dailyCap" className="input num" inputMode="numeric" value={cap} onChange={(e) => setCap(e.target.value.replace(/[^0-9]/g, ""))} />
        <small className="muted">We pay for these texts, so keep it near what businesses need.</small></div>
    </FormDialog>
  );
}
