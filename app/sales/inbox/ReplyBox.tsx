"use client";
/**
 * The reply box shared by the Inbox (3.7) and the message screen (3.8). It starts from a waiting AI draft when there is
 * one (approving it sends it, exactly as in Autopilot), or a blank reply; free times from the rep's own calendar can be
 * dropped in. Sending goes from the signed-in person's own mailbox with the business's unsubscribe footer, and only
 * when they press the button: nothing here sends on its own.
 */

import { useEffect, useState } from "react";
import { useRun } from "@/components/console/useRun";
import { useToast } from "@/components/ui/Toast";
import { freeTimes } from "../actions";
import { emailLead } from "../mail-actions";
import { approveDraft } from "../autopilot/actions";
import { draftReply } from "../workspace-actions";
import type { ReplySel } from "./detail";

type Slot = { start: string; end: string };

/** Formats a free slot in the person's own time zone, e.g. "Tue 1 Dec 10:00". */
const fmt = (iso: string) => new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "short" }).format(new Date(iso));

/** Reply box for a thread. Nothing is sent until the rep presses the approve-and-send button. */
export function ReplyBox({ s, readOnly, label = "Approve & send", children, onSent }: { s: NonNullable<ReplySel>; readOnly?: boolean; label?: string; children?: React.ReactNode; onSent?: () => void }) {
  const toast = useToast();
  const { run, fire, pending } = useRun();
  const [body, setBody] = useState(s.draft?.body ?? "");
  const [subject, setSubject] = useState(s.draft?.subject || `Re: ${s.company}`);
  const [slots, setSlots] = useState<Slot[] | null>(null);

  useEffect(() => {
    if (!s.canReply) return;
    let live = true;
    freeTimes({ leadId: s.leadId, durationMin: 30, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" })
      .then((r) => { if (!live || !r.ok) return; const seen = new Set<string>(); setSlots(r.slots.filter((x) => { const d = x.start.slice(0, 10); if (seen.has(d)) return false; seen.add(d); return true; }).slice(0, 3)); })
      .catch(() => {});
    return () => { live = false; };
  }, [s.leadId, s.canReply]);

  async function send() {
    if (readOnly) { toast("Your account is read-only, so selling is paused until the payment is sorted."); return; }
    if (!s.canReply) { toast(s.blocked ?? "You can’t reply to this one from here."); return; }
    if (!body.trim()) { toast("Write your reply first."); return; }
    const err = s.draft ? await run(approveDraft({ suggestionId: s.draft.id, subject, body }))
      : await run(emailLead({ leadId: s.leadId, subject, body, asReply: s.asReply }));
    if (!err) { setBody(""); onSent?.(); }
  }

  return (
    <div className="panel" style={{ borderColor: "#111" }}>
      <div className="panel-h"><span className="row" style={{ gap: 8 }}><b className="small">Reply from your mailbox</b>{s.draft && <span className="tag syn">AI draft</span>}</span>
        <span className="tiny muted">{s.draft ? "Drafted from this lead’s notes and approved knowledge. Check it before sending." : "Write it yourself, or ask for an AI draft."}</span></div>
      <div className="pad stack s8">
        <div className="field"><label htmlFor={`sub-${s.id}`}>Subject</label><input id={`sub-${s.id}`} className="input" value={subject} maxLength={150} onChange={(e) => setSubject(e.target.value)} /></div>
        <div className="field"><label htmlFor={`rep-${s.id}`}>Your reply</label>
          <textarea id={`rep-${s.id}`} className="textarea" style={{ minHeight: 150 }} value={body} maxLength={20000} onChange={(e) => setBody(e.target.value)} /></div>
        {!!slots?.length && <div className="row" style={{ gap: 6 }}><span className="small">Insert times (your calendar is free):</span>
          {slots.map((x) => <button key={x.start} type="button" className="chip" onClick={() => setBody((b) => `${b.replace(/\s+$/, "")}${b.trim() ? "\n" : ""}${fmt(x.start)}`)}>{fmt(x.start)}</button>)}</div>}
        <div className="row between">
          <span className="tiny muted">{s.canReply ? "Sends from your own mailbox. The unsubscribe footer is added automatically." : s.blocked}</span>
          <span className="row" style={{ gap: 6 }}>
            {children}
            {!s.draft && <button type="button" className="btn sm" disabled={pending || !s.canReply} onClick={() => fire(draftReply({ leadId: s.leadId }))}>Use AI draft</button>}
            <button type="button" className={"btn lime sm" + (s.canReply && !readOnly ? "" : " dis")} aria-disabled={!s.canReply || readOnly} disabled={pending} onClick={send}>{label}</button>
          </span>
        </div>
      </div>
    </div>
  );
}
