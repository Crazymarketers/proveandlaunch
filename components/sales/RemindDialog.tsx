"use client";
/**
 * Design: the shared "Remind me" dialog (Sales Floor, Meetings). Sets the lead's next step and time: it shows in
 * Follow-ups and on the overview when it's due, and a note goes on the lead's timeline. Email and text reminders to the
 * rep aren't sent yet, so only the in-app reminder is offered.
 */

import { useState } from "react";
import { Modal } from "./Modal";
import { useRun } from "@/components/console/useRun";
import { setReminder } from "@/app/sales/workspace-actions";

const WHATS = ["Call back", "Send pricing", "Check in", "Follow up on proposal", "Confirm the meeting"];

/** Local "YYYY-MM-DDTHH:mm" for a datetime-local input. */
const local = (d: Date) => new Date(+d - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
function suggestions(now = new Date()) {
  const at = (days: number, h: number) => { const d = new Date(now); d.setDate(d.getDate() + days); d.setHours(h, 0, 0, 0); return d; };
  const mon = (() => { const d = at(1, 9); while (d.getDay() !== 1) d.setDate(d.getDate() + 1); return d; })();
  return [
    { d: at(1, 10), why: "Tomorrow morning, when calls connect best" },
    { d: at(2, 14), why: "Gives them two days to read your email" },
    { d: mon, why: "Start of the week, before diaries fill up" },
  ].map((x) => ({ ...x, v: local(x.d), l: x.d.toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) }));
}

/** Set a reminder to follow up with a lead. */
export function RemindDialog({ open, onClose, lead }: { open: boolean; onClose: () => void; lead: { id: string; name: string } | null }) {
  const { run, pending } = useRun();
  const [what, setWhat] = useState(WHATS[0]);
  const [at, setAt] = useState("");
  const [note, setNote] = useState("");
  const [err, setErr] = useState("");
  const [was, setWas] = useState(open);
  const sugg = suggestions();
  if (open !== was) { setWas(open); if (open) { setWhat(WHATS[0]); setAt(sugg[0].v); setNote(""); setErr(""); } }
  if (!lead) return null;
  async function save() {
    const d = new Date(at);
    if (!at || Number.isNaN(+d)) { setErr("Pick a date and time."); return; }
    if (+d < Date.now() - 60_000) { setErr("Pick a time in the future."); return; }
    const e = await run(setReminder({ leadId: lead!.id, what, at: d.toISOString(), note }), { onOk: () => onClose() });
    if (e) setErr(e);
  }
  return (
    <Modal open={open} onClose={onClose} eyebrow={`Reminder · ${lead.name}`} title="When should we remind you?"
      actions={<><button type="button" className="btn ghost" onClick={onClose}>Cancel</button><button type="button" className="btn" onClick={save} disabled={pending} aria-busy={pending}>Set reminder</button></>}>
      <div className="field"><span className="flabel">Remind me to</span><div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
        {WHATS.map((w) => <button key={w} type="button" className={"chip" + (what === w ? " on" : "")} aria-pressed={what === w} onClick={() => setWhat(w)}>{w}</button>)}
      </div></div>
      <div className="field"><span className="flabel">Suggested times</span>
        <div className="g2" style={{ gap: 8, gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))" }}>
          {sugg.map((s) => <button key={s.v} type="button" className={"selcard" + (at === s.v ? " on" : "")} aria-pressed={at === s.v} onClick={() => { setAt(s.v); setErr(""); }}><b className="small">{s.l}</b><span className="tiny muted">{s.why}</span></button>)}
        </div></div>
      <div className="field"><label htmlFor="rem-at">Or choose a time</label><input id="rem-at" className="input" type="datetime-local" value={at} onChange={(e) => { setAt(e.target.value); setErr(""); }} style={{ maxWidth: 260 }} /></div>
      <div className="field"><span className="flabel">Notify me</span><div className="row" style={{ gap: 6 }}><span className="chip on">In Prove and Launch</span></div>
        <span className="help">Shows in Follow-ups and on your overview when it’s due.</span></div>
      <div className="field"><label htmlFor="rem-n">Note (optional)</label><input id="rem-n" className="input" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="e.g. ask about the 40-truck pricing" /></div>
      {err && <p className="ferr" role="alert">{err}</p>}
    </Modal>
  );
}
