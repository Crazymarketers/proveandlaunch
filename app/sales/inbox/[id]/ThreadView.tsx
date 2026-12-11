"use client";
/**
 * Design: Inbox → Message (3.8), client part. The conversation, "what the buyer said" (the outcome tag that feeds the
 * learning loop) and the reply box. Sends only when the person presses Send reply.
 */

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRun } from "@/components/console/useRun";
import { markReplyDone, tagOutcome } from "../../workspace-actions";
import type { ReplySel } from "../detail";
import { ReplyBox } from "../ReplyBox";

const OUTCOMES: [string, string][] = [["interested", "Interested"], ["too_expensive", "Too expensive"], ["not_now", "Not now"], ["wrong_fit", "Wrong fit"]];

/** One email or text thread with its reply box. */
export function ThreadView({ sel: s, readOnly, others }: { sel: ReplySel; readOnly: boolean; others: { id: number; label: string }[] }) {
  const router = useRouter();
  const { fire, pending } = useRun();
  return (
    <div className="stack s20">
      <div className="row between top-a" style={{ gap: 20, flexWrap: "wrap" }}>
        <div className="pg-h"><span className="eyebrow">Sales department · Inbox</span><h1>Reply from {s.name}</h1>
          <p>{s.name} · {s.company} · Email</p>
          <span className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 8 }}><span className={s.kindTag}>{s.kind}</span><span className="tag">Lead owner: {s.owner}</span>
            <Link className="btn sm" href="/sales/inbox">Back to Inbox</Link>
            <button type="button" className="btn sm" disabled={pending} onClick={() => fire(markReplyDone({ activityId: s.id, done: !s.done }), { onOk: () => { if (!s.done) router.push("/sales/inbox"); } })}>{s.done ? "Move back to Inbox" : "Mark as done"}</button></span></div>
        <div><div className="field" style={{ minWidth: 260 }}><label htmlFor="conv">Conversation</label>
          <select id="conv" className="select" value={s.id} onChange={(e) => router.push(`/sales/inbox/${e.target.value}`)}>{others.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}</select></div></div>
      </div>
      <div className="g2" style={{ alignItems: "start" }}>
        <div className="stack s20">
          <div className="panel"><div className="panel-h"><b>Messages</b></div>
            <div className="list">
              {s.messages.map((m, i) => <div key={i} className="li" style={{ display: "block", padding: "12px 18px" }}><span className="tiny muted">{m.from} · {m.when}</span><div className="small" style={{ whiteSpace: "pre-line", marginTop: 4 }}>{m.text}</div></div>)}
              {!s.messages.length && <div className="li" style={{ display: "block", padding: "12px 18px" }}><span className="tiny muted">{s.name} · {s.when}</span><div className="small" style={{ whiteSpace: "pre-line", marginTop: 4 }}>{s.text ?? s.textNote ?? "Reply received."}</div></div>}
            </div></div>
          {s.done ? <div className="notice lime"><span><b>Handled.</b> Marked as done.</span></div> : <ReplyBox s={s} readOnly={readOnly} label="Send reply" onSent={() => router.refresh()} />}
        </div>
        <div className="panel"><div className="panel-h"><b>What the buyer said</b></div>
          <div className="pad stack s8"><span className="small muted">Tag the outcome. It feeds the learning loop.</span>
            <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>{OUTCOMES.map(([k, l]) => <button key={k} type="button" className="btn sm" disabled={pending || readOnly} onClick={() => fire(tagOutcome({ leadId: s.leadId, outcome: k as "interested", notes: `Outcome from their reply: ${l}` }))}>{l}</button>)}</div>
            <span className="tiny muted">Sorted as <b>{s.kind}</b> by plain-language rules: {s.why}</span>
          </div></div>
      </div>
    </div>
  );
}
