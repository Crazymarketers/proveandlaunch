"use client";
/**
 * Design: Conversations → Call (3.11), client part. Plays the recording (served by /api/calls/[id]/recording, which checks
 * the person and audits each play), shows the transcript, and lets the rep approve the AI summary or set a follow-up.
 */

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { RemindDialog } from "@/components/sales/RemindDialog";
import { approveCallSummary } from "../../actions";

type Props = {
  call: { id: string; leadId: string | null; name: string; company: string; rep: string; when: string; length: string; outcome: string; consent: boolean; recording: string; transcriptError: string | null };
  lines: { who: string; text: string }[];
  summary: { id: string; status: string; summary: string; outcome: "interested" | "too_expensive" | "not_now" | "wrong_fit" | null; nextStep: string } | null;
  others: { id: string; label: string }[];
};
const STATUS: Record<string, [string, string]> = { draft: ["Waiting for review", "tag lime"], approved: ["Approved", "tag ok"], rejected: ["Dismissed", "tag ghost"] };

/** One call: transcript, AI summary to approve, and the rep's other calls. */
export function CallDetail({ call: c, lines, summary: s, others }: Props) {
  const router = useRouter();
  const { fire, pending } = useRun();
  const [play, setPlay] = useState(false);
  const [rem, setRem] = useState(false);
  return (
    <div className="stack s20">
      <div className="row between top-a" style={{ gap: 20, flexWrap: "wrap" }}>
        <div className="pg-h"><span className="eyebrow">Sales department · Call</span><h1>{c.name}</h1>
          <p>{[c.company, c.when, c.length, `by ${c.rep}`].filter(Boolean).join(" · ")}</p>
          <span className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 10 }}><span className="tag ok">{c.outcome}</span>
            <span className="tag">{c.consent ? "Consent to record: given" : "Not recorded"}</span>
            {c.leadId && <Link className="btn sm" href={`/sales/leads/${c.leadId}`}>Open lead</Link>}<Link className="btn ghost sm" href="/sales/conversations">Back to Conversations</Link></span></div>
        <div className="field" style={{ minWidth: 260 }}><label htmlFor="callsel">Call</label>
          <select id="callsel" className="select" value={c.id} onChange={(e) => router.push(`/sales/conversations/${e.target.value}`)}>{others.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}</select></div>
      </div>
      <div className="panel pad row" style={{ gap: 14 }}>
        {c.recording === "available"
          ? (play ? <audio controls autoPlay src={`/api/calls/${c.id}/recording`} style={{ width: "100%" }} aria-label={`Recording of the call with ${c.name}`} />
            : <><button type="button" className="btn lime" onClick={() => setPlay(true)}>▶ Play recording</button><span className="small muted">{c.length}</span></>)
          : <span className="small muted">{c.recording === "processing" ? "The recording is still processing. Check back in a few minutes." : c.recording === "failed" ? "The recording couldn’t be processed." : "This call wasn’t recorded. Recording is never required."}</span>}
      </div>
      <div className="g2" style={{ alignItems: "start" }}>
        <div className="panel"><div className="panel-h"><b>Transcript</b></div>
          <div className="list">
            {lines.map((l, i) => <div key={i} className="li" style={{ display: "grid", gridTemplateColumns: "82px 1fr", gap: 12, padding: "12px 18px" }}><b className="small">{l.who}</b><span className="small">{l.text}</span></div>)}
            {!lines.length && <div className="li small muted" style={{ padding: "12px 18px" }}>{c.transcriptError ?? "No transcript for this call. Transcripts are kept only for recorded calls."}</div>}
          </div></div>
        <div className="panel"><div className="panel-h"><b>AI summary</b>{s && STATUS[s.status] && <span className={STATUS[s.status][1]}>{STATUS[s.status][0]}</span>}</div>
          <div className="pad stack s8">
            {s ? <>
              <span className="small">{s.summary || "No summary text."}</span>
              {s.nextStep && <><b className="small">Next step</b><span className="small">{s.nextStep}</span></>}
            </> : <span className="small muted">{lines.length ? "The summary is written a few minutes after the transcript arrives." : "No AI summary: there’s no transcript. Add notes on the lead instead."}</span>}
            <div className="row" style={{ gap: 8 }}>
              {s?.status === "draft" && <button type="button" className="btn lime" disabled={pending} onClick={() => fire(approveCallSummary({ suggestionId: s.id, summary: s.summary, outcome: s.outcome, nextStep: s.nextStep || undefined }), { onOk: () => router.refresh() })}>Approve summary</button>}
              {c.leadId && <button type="button" className="btn" onClick={() => setRem(true)}>Create follow-up</button>}
            </div>
          </div></div>
      </div>
      <RemindDialog open={rem} onClose={() => setRem(false)} lead={c.leadId ? { id: c.leadId, name: c.name } : null} />
    </div>
  );
}
