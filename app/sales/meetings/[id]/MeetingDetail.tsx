"use client";
/** Design: Meetings → Meeting (3.13), client part: the brief, agenda, likely questions and "after the meeting". */

import Link from "next/link";
import { useRouter } from "next/navigation";
import type { MeetingSel } from "../detail";
import { OutcomeForm } from "../OutcomeForm";

/** One meeting (3.13): prep brief, outcome and reminders. */
export function MeetingDetail({ sel: s, others, readOnly }: { sel: MeetingSel; others: { id: string; label: string }[]; readOnly: boolean }) {
  const router = useRouter();
  return (
    <div className="stack s20">
      <div className="row between top-a" style={{ gap: 20, flexWrap: "wrap" }}>
        <div className="pg-h"><span className="eyebrow">Sales department · Meetings</span><h1>{s.title}</h1>
          <p>{[s.when, `${s.length} min`, s.lead, s.company].join(" · ")}</p>
          <span className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 10 }}><span className="tag">{s.response}</span>{s.outcome && <span className="tag ok">{s.outcome}</span>}
            <Link className="btn sm" href="/sales/meetings">Back to Meetings</Link><Link className="btn sm" href={`/sales/leads/${s.leadId}`}>Open lead</Link>
            {s.joinUrl && <a className="btn ghost sm" href={s.joinUrl} target="_blank" rel="noopener noreferrer">Join ↗</a>}</span></div>
        <div className="field" style={{ minWidth: 260 }}><label htmlFor="msel">Meeting</label>
          <select id="msel" className="select" value={s.id} onChange={(e) => router.push(`/sales/meetings/${e.target.value}`)}>{others.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}</select></div>
      </div>
      <div style={{ display: "grid", gap: 16, gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 280px), 1fr))", alignItems: "start" }}>
        <div className="panel"><div className="panel-h"><b>Brief</b>{s.brief && <span className="tag syn">AI</span>}</div>
          <div className="pad stack s8">
            {s.why && <span className="small"><b>Why they said yes:</b> {s.why}</span>}
            {s.lastTouch && <span className="small"><b>Last touch:</b> {s.lastTouch}</span>}
            {s.brief?.research.map((r) => <span key={r} className="small">• {r}</span>)}
            {!s.brief && <span className="small muted">No AI brief yet. Prepare one for {s.lead} on the <Link href={`/sales/floor?lead=${s.leadId}`}>Sales Floor</Link>.</span>}
          </div></div>
        <div className="panel"><div className="panel-h"><b>Agenda</b>{!s.brief?.agenda.length && <span className="tiny muted">Standard outline</span>}</div>
          <div className="pad">{s.brief?.agenda.length ? <ol className="small stack s4" style={{ margin: 0, paddingLeft: 18 }}>{s.brief.agenda.map((a) => <li key={a}>{a}</li>)}</ol>
            : <ol className="small stack s4" style={{ margin: 0, paddingLeft: 18 }}><li>Confirm the problem in their words</li><li>Show what matches their situation</li><li>Agree a next step with a date</li></ol>}</div></div>
        <div className="panel"><div className="panel-h"><b>Likely questions</b></div>
          <div className="pad stack s8">
            {s.objections.map((o) => <div key={o.q} className="stack s4"><b className="small">“{o.q}”</b><span className="small">{o.a}</span><span className="tiny muted">Approved answer · playbook</span></div>)}
            {s.brief?.questions.map((q) => <span key={q} className="small">• {q}</span>)}
            {!s.objections.length && !s.brief?.questions.length && <span className="small muted">Approved objection answers from a playbook, and the AI brief’s questions, show here.</span>}
          </div></div>
      </div>
      <div>
        <div className="panel"><div className="panel-h"><b>After the meeting</b></div>
          <div className="pad">{s.outcome ? <span className="small">Logged: <b>{s.outcome}</b>.</span> : <OutcomeForm meetingId={s.id} started={s.started} readOnly={readOnly} onSaved={() => router.refresh()} />}</div></div>
      </div>
    </div>
  );
}
