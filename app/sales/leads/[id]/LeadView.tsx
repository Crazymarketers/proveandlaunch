/**
 * Page `/sales/leads/[id]`, the view part. Permission checked on the server by the page: `sales.workspace` via
 * salesPage. A rep sees only their own leads; the owner, sales co-admins and sales managers see the team's. Brings the
 * lead's panels together; every action is checked again on the server.
 */
"use client";
import Link from "next/link";
import { PlaybookPanel } from "@/components/sales/PlaybookPanel";
import type { PanelPlaybook } from "@/products/launch/sales";
import { useRef, useState, type FormEvent } from "react";
import { useRun } from "@/components/console/useRun";
import { STAGES, stageLabel, useStageMove } from "@/components/sales/StageMove";
import { logActivity, markOptedOut, reassignLead, setForecast } from "../../actions";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { AssistantPanel, type AssistantData } from "./AssistantPanel";
import { MeetingPanel, type CalendarView, type MeetingView } from "./MeetingPanel";
import { SequencePanel, type SequenceData } from "./SequencePanel";
import { EmailPanel, type EmailData } from "./EmailPanel";
import { CallPanel, type CallData, type CallSummaryView } from "./CallPanel";
import { InvoicePanel, type InvoiceData } from "./InvoicePanel";

type Lead = { forecast?: string | null; closeOn?: string | null; id: string; name: string; title: string; company: string; city: string; email: string | null; phone: string | null; dnc?: boolean; stage: string; valueCents: number;
  nextStep: string; nextAt: string; overdue: boolean; owner: string; ownerId: string; lastOutcome: string; size: string; signals: string[]; website: string | null; insight: string; hot: string; optedOut: boolean };
const KINDS: [string, string][] = [["call", "Call"], ["email", "Email"], ["meeting", "Meeting"], ["text", "Text"], ["note", "Note"]];

/**
 * One lead: details, history with outcome tags, and the panels for calls, email, sequences, meetings, invoices, the
 * AI assistant and the playbook.
 */
export function LeadView({ lead, history, outcomes, callResults = [], forecasts = [], team, assistant, sequences, email, calls, callSummary, isOwner, meeting, playbooks, invoices = null }: { playbooks: PanelPlaybook[] | null; invoices?: InvoiceData; lead: Lead; history: { id: number; when: string; text: string; by: string }[]; outcomes: [string, string][]; callResults?: [string, string][]; forecasts?: [string, string][]; team: { id: string; name: string }[]; assistant: AssistantData; sequences: SequenceData; email: EmailData; calls: CallData; callSummary: CallSummaryView; isOwner: boolean;
  meeting: { calendar: CalendarView; meetings: MeetingView[]; blocked: string | null; connectError: string | null } }) {
  const { run, fire, pending } = useRun();
  const { move, drawer } = useStageMove();
  const { ask, dialog } = useConfirm();
  const optOut = () => ask({ title: `Mark ${lead.name} as opted out?`, danger: true, verb: "Mark as opted out",
    description: "They asked not to be contacted. No one on Prove and Launch, in any business, will be able to contact them again, and this lead closes as lost. Only Prove and Launch support can undo it." },
    () => run(markOptedOut({ leadId: lead.id })));
  const form = useRef<HTMLFormElement>(null);
  const [kind, setKind] = useState("call");
  const [outcome, setOutcome] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [notes, setNotes] = useState("");
  const [nextStep, setNextStep] = useState("");
  const [nextAt, setNextAt] = useState("");
  const [err, setErr] = useState<{ field?: string; msg: string } | null>(null);
  const [fc, setFc] = useState(lead.forecast ?? "");
  const [closeOn, setCloseOn] = useState(lead.closeOn ?? "");
  const [fcErr, setFcErr] = useState<string | null>(null);
  const open = lead.stage !== "won" && lead.stage !== "lost";
  const saveForecast = () => { setFcErr(null); return run(setForecast({ leadId: lead.id, forecast: (fc || null) as "commit" | null, closeOn: closeOn || null }), { onFail: (r) => setFcErr(r.error) }); };
  const tagged = kind === "call" || kind === "email" || kind === "meeting" || kind === "text";

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    if (notes.length > 2000) { setErr({ field: "notes", msg: "Keep notes under 2,000 characters." }); return; }
    const at = nextAt ? new Date(nextAt) : null;
    if (at && Number.isNaN(+at)) { setErr({ field: "nextAt", msg: "Pick a date and time." }); return; }
    await run(logActivity({ leadId: lead.id, kind: kind as "call", callResult: kind === "call" ? (result as "reached" | null) : null, outcome: tagged ? (outcome as "interested" | null) : null, notes, nextStep: nextStep || undefined, nextAt: at ? at.toISOString() : undefined }), {
      onOk: () => { setOutcome(null); setResult(null); setNotes(""); setNextStep(""); setNextAt(""); },
      onFail: (r) => setErr({ field: r.field, msg: r.error }),
    });
  }
  const focusLog = (k = "call") => { setKind(k); setTimeout(() => form.current?.querySelector<HTMLElement>("textarea")?.focus(), 0); form.current?.scrollIntoView({ behavior: "smooth", block: "start" }); };

  return (
    <div className="stack s20">
      <Link className="small" href="/sales/pipeline">← Back to pipeline</Link>
      <div className="row between" style={{ flexWrap: "wrap", gap: 12, alignItems: "flex-end" }}>
        <div className="pg-h"><span className="eyebrow">Sales · lead</span><h1>{lead.name}</h1><p>{lead.title} at {lead.company} · {lead.city}</p></div>
      </div>
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        <span className="tag">{stageLabel(lead.stage)}</span>
        <span className="tag">Owner: {lead.owner}</span>
        {lead.lastOutcome && <span className="tag lime">Last outcome: {lead.lastOutcome}</span>}
        {lead.hot && !lead.optedOut && <span className="tag ink" title={lead.hot}>Hot lead<span className="sr-only">: {lead.hot}</span></span>}
        {lead.optedOut && <span className="tag alert">Opted out · do not contact</span>}
        <span className="sp" style={{ flex: 1 }} />
        <button type="button" className="btn sm lime" onClick={() => focusLog("call")}>Log a call</button>
        {!lead.optedOut && <button type="button" className="btn sm" onClick={() => document.getElementById("c-meet")?.scrollIntoView({ behavior: "smooth", block: "start" })}>Book a meeting</button>}
        {!lead.optedOut && <button type="button" className="btn sm" onClick={() => focusLog("note")}>Schedule follow-up</button>}
        {!lead.optedOut && invoices && <button type="button" className="btn sm" onClick={() => document.getElementById("c-invoice")?.scrollIntoView({ behavior: "smooth", block: "start" })}>Send invoice</button>}
        <label className="sr-only" htmlFor="stage">Stage</label>
        <select id="stage" className="select" style={{ width: "auto", minHeight: 36 }} value={lead.stage} onChange={(e) => move(lead, e.target.value)}>
          {STAGES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
        {team.length > 1 && (
          <>
            <label className="sr-only" htmlFor="owner">Lead owner</label>
            <select id="owner" className="select" style={{ width: "auto", minHeight: 36 }} value={lead.ownerId} onChange={(e) => fire(reassignLead({ leadId: lead.id, to: e.target.value }))}>
              {team.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </>
        )}
      </div>

      <div className="g3">
        <section className="card" aria-labelledby="c-contact">
          <h2 id="c-contact">Contact</h2>
          <div className="row-i"><span className="small muted">Email</span><b className="small">{lead.optedOut ? "Opted out" : lead.email ? <a href={`mailto:${lead.email}`}>{lead.email}</a> : "Not revealed"}</b></div>
          <div className="row-i"><span className="small muted">Phone</span><b className="small">{lead.optedOut ? "Opted out" : lead.phone ? <><a href={`tel:${lead.phone.replace(/\s/g, "")}`}>{lead.phone}</a>{lead.dnc && <span className="tag alert" style={{ marginLeft: 6 }}>Do not call list</span>}</> : "—"}</b></div>
          <div className="row-i"><span className="small muted">Email status</span><b className="small">{lead.email ? "Verified" : "Not checked"}</b></div>
          <div className="row-i"><span className="small muted">Company size</span><b className="small">{lead.size}</b></div>
        </section>
        <section className="card" aria-labelledby="c-why">
          <h2 id="c-why">Why now</h2>
          <span className="tag ink" style={{ alignSelf: "flex-start" }}>Signals</span>
          {lead.signals.length ? <ul className="small" style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 6 }}>{lead.signals.map((s) => <li key={s}>{s}</li>)}</ul>
            : <p className="small" style={{ margin: 0 }}>No recent signals. Use what you know about {lead.company}.</p>}
          {lead.insight && <><span className="tag lime" style={{ alignSelf: "flex-start" }}>Research insight</span><p className="small" style={{ margin: 0 }}>{lead.insight}</p></>}
        </section>
        <section className="card" aria-labelledby="c-next">
          <h2 id="c-next">Next step</h2>
          <p className="small" style={{ margin: 0 }}>{lead.optedOut ? "None. They asked not to be contacted." : lead.nextStep || "No next step yet."}</p>
          {lead.nextAt && !lead.optedOut && <span className={lead.overdue ? "tag alert" : "tag lime"} style={{ alignSelf: "flex-start" }}>{lead.nextAt}</span>}
          {!lead.optedOut && (lead.email || lead.phone) && <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start" }} onClick={optOut} disabled={pending}>They asked not to be contacted</button>}
          {open && !lead.optedOut && forecasts.length > 0 && (
            <div className="stack s8">
              <div className="split even">
                <div className="field"><label htmlFor="fc">Forecast</label>
                  <select id="fc" className="select" value={fc} onChange={(e) => setFc(e.target.value)}><option value="">Not set</option>{forecasts.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
                <div className="field"><label htmlFor="close">Expected close</label>
                  <input id="close" type="date" className="input" value={closeOn} onChange={(e) => setCloseOn(e.target.value)} aria-invalid={!!fcErr} aria-describedby={fcErr ? "fc-e" : undefined} /></div>
              </div>
              {fcErr && <p className="ferr" id="fc-e" role="alert">{fcErr}</p>}
              <button type="button" className="btn sm" style={{ alignSelf: "flex-start" }} onClick={saveForecast} disabled={pending || (fc === (lead.forecast ?? "") && closeOn === (lead.closeOn ?? ""))}>Save forecast</button>
            </div>
          )}
        </section>
      </div>

      <MeetingPanel leadId={lead.id} leadName={lead.name} contactEmail={lead.email} {...meeting} />

      {!lead.optedOut && <EmailPanel leadId={lead.id} name={lead.name} email={lead.email} data={email} isOwner={isOwner} />}
      {!lead.optedOut && <CallPanel leadId={lead.id} name={lead.name} data={calls} summary={callSummary} outcomes={outcomes} />}
      {!lead.optedOut && <InvoicePanel leadId={lead.id} name={lead.name} data={invoices} isOwner={isOwner} />}
      {!lead.optedOut && <AssistantPanel leadId={lead.id} data={assistant} outcomes={outcomes} />}
      {!lead.optedOut && <PlaybookPanel playbooks={playbooks} where="lead" />}
      {!lead.optedOut && <SequencePanel leadId={lead.id} name={lead.name} data={sequences} isOwner={isOwner} />}

      <form ref={form} className="card" onSubmit={submit} noValidate aria-labelledby="c-log" style={{ scrollMarginTop: 80 }}>
        <h2 id="c-log">Log what happened</h2>
        <div className="seg" role="group" aria-label="What did you do?" style={{ alignSelf: "flex-start", flexWrap: "wrap" }}>
          {KINDS.map(([k, l]) => <button key={k} type="button" className={kind === k ? "on" : undefined} aria-pressed={kind === k} onClick={() => setKind(k)}>{l}</button>)}
        </div>
        {kind === "call" && callResults.length > 0 && (
          <fieldset className="chips">
            <legend className="eyebrow" style={{ marginBottom: 8 }}>What happened (optional)</legend>
            {callResults.map(([k, l]) => <button key={k} type="button" className="chipx" aria-pressed={result === k} onClick={() => setResult(result === k ? null : k)}>{l}</button>)}
            {result === "do_not_call" && <p className="small muted" style={{ margin: "8px 0 0", flexBasis: "100%" }}>Logging this adds them to the opt-out list and closes the lead. Nobody here will call or text them again.</p>}
            {result === "bad_number" && <p className="small muted" style={{ margin: "8px 0 0", flexBasis: "100%" }}>Logging this stops anyone here dialling this number again.</p>}
          </fieldset>
        )}
        {tagged && (
          <fieldset className="chips">
            <legend className="eyebrow" style={{ marginBottom: 8 }}>Outcome (optional)</legend>
            {outcomes.map(([k, l]) => <button key={k} type="button" className="chipx" aria-pressed={outcome === k} onClick={() => setOutcome(outcome === k ? null : k)}>{l}</button>)}
          </fieldset>
        )}
        <div className="field">
          <label htmlFor="notes">Notes</label>
          <textarea id="notes" className="textarea input" rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="What did you learn?" maxLength={2000}
            aria-invalid={err?.field === "notes"} aria-describedby={err?.field === "notes" ? "notes-e" : undefined} />
          {err?.field === "notes" && <p className="ferr" id="notes-e" role="alert">{err.msg}</p>}
        </div>
        <div className="split even">
          <div className="field"><label htmlFor="next">Next step</label><input id="next" className="input" value={nextStep} onChange={(e) => setNextStep(e.target.value)} maxLength={200} placeholder="Send the Starter price" /></div>
          <div className="field">
            <label htmlFor="when">{kind === "meeting" ? "Meeting date and time" : "Follow up on"}</label>
            <input id="when" type="datetime-local" className="input" value={nextAt} onChange={(e) => setNextAt(e.target.value)} aria-invalid={err?.field === "nextAt"} aria-describedby={err?.field === "nextAt" ? "when-e" : undefined} />
            {err?.field === "nextAt" && <p className="ferr" id="when-e" role="alert">{err.msg}</p>}
          </div>
        </div>
        {err && !err.field && <p className="ferr" role="alert">{err.msg}</p>}
        <button type="submit" className="btn lime" style={{ alignSelf: "flex-start" }} disabled={pending}>{pending ? "Saving…" : `Log ${KINDS.find(([k]) => k === kind)![1].toLowerCase()}`}</button>
      </form>

      <section className="card" aria-labelledby="c-hist">
        <h2 id="c-hist">History</h2>
        {history.length ? (
          <ul className="tl">{history.map((h) => <li key={h.id}><span className="w">{h.when}</span><span>{h.text} <span className="tiny muted">· {h.by}</span></span></li>)}</ul>
        ) : <p className="small muted" style={{ margin: 0 }}>Nothing logged yet. Your first call goes here.</p>}
      </section>
      {drawer}
      {dialog}
    </div>
  );
}
