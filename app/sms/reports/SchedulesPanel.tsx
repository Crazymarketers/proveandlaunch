/**
 * Scheduled reports on `/sms/reports` (client; BetaSMS spec phase 4b, migration 0100): "send me my report every day at
 * 5pm as Excel". The email carries a link only; the person signs in to download, under the same rules as the buttons
 * above. The server checks sms.send, downloads switched on for the business, and at most 5 per person.
 */
"use client";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm } from "@/components/console/FormDialog";
import type { ReportSchedule } from "@/products/messaging/messaging/support";
import { deleteReportSchedule, saveReportSchedule } from "../actions";

const EVERY = { day: "Every day", week: "Every Monday (the week before)", month: "On the 1st (the month before)" } as const;
const FORMAT = { xlsx: "Excel", csv: "CSV", pdf: "PDF summary" } as const;
const hour = (h: number) => `${String(h).padStart(2, "0")}:00`;
const when = (d: Date) => new Date(d).toLocaleString("en-GB", { timeZone: "Africa/Lagos", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** The list of the person's scheduled reports, with Add and Stop. */
export function SchedulesPanel({ schedules }: { schedules: ReportSchedule[] }) {
  const { run, fire, pending } = useRun();
  const [adding, setAdding] = useState(false);
  const [every, setEvery] = useState<keyof typeof EVERY>("day");
  const [at, setAt] = useState("17");
  const [format, setFormat] = useState<keyof typeof FORMAT>("xlsx");
  return (
    <section className="panel" aria-labelledby="sc-h"><div className="panel-h"><h2 className="h2" id="sc-h">Reports by email</h2>
      {schedules.length < 5 && <button type="button" className="btn ghost sm" onClick={() => setAdding(true)}>Schedule a report</button>}</div>
      {schedules.length ? <div className="list">{schedules.map((s) => (
        <div className="li" key={s.id}><span className="grow"><b className="small">{EVERY[s.every]} at {hour(s.hour)} (Lagos) · {FORMAT[s.format]}</b>
          <small>Next email {when(s.nextAt)}{s.lastSentAt ? ` · last sent ${when(s.lastSentAt)}` : ""}</small></span>
          <button type="button" className="btn ghost sm" disabled={pending} onClick={() => fire(deleteReportSchedule({ id: s.id }))}>Stop</button></div>))}
      </div> : <div className="empty" style={{ padding: 16 }}><span className="small">Get your report by email at close of work, every week or every month. The email has a link; you sign in to download, so your figures never sit in a mailbox.</span></div>}
      {adding && <FormDialog eyebrow="Reports" title="Schedule a report" verb="Schedule report" onClose={() => setAdding(false)}
        onSubmit={() => runForm(run, saveReportSchedule({ every, hour: Number(at), format }), () => setAdding(false))}>
        <div className="field"><label htmlFor="sc-e">How often</label>
          <select id="sc-e" className="select" value={every} onChange={(e) => setEvery(e.target.value as keyof typeof EVERY)}>
            {Object.entries(EVERY).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
        <div className="field"><label htmlFor="sc-h2">At (Lagos time)</label>
          <select id="sc-h2" className="select" value={at} onChange={(e) => setAt(e.target.value)}>
            {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hour(h)}</option>)}</select>
          <small className="muted">A daily report covers that day up to the hour it goes out (days are counted in UTC, like the page above).</small></div>
        <div className="field"><label htmlFor="sc-f">File</label>
          <select id="sc-f" className="select" value={format} onChange={(e) => setFormat(e.target.value as keyof typeof FORMAT)}>
            {Object.entries(FORMAT).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
      </FormDialog>}
    </section>
  );
}
