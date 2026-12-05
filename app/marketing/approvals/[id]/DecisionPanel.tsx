"use client";
/**
 * Approval decision panel (client): approve, reject or edit and approve, with a note. Shown only to people who may
 * decide; the server checks again.
 */

import { useRouter } from "next/navigation";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import * as A from "../../actions";

type Status = "pending" | "approved" | "rejected" | "withdrawn";
const DONE: Record<Status, string> = { pending: "Waiting for a marketing lead or the owner.", approved: "Approved", rejected: "Sent back", withdrawn: "Withdrawn by the person who sent it." };

/** Approve, send back with a note, or edit and approve. The server refuses anyone deciding their own work. */
export function DecisionPanel({ id, status, canDecide, canEdit, mine, fields, decidedBy }: {
  id: string; status: Status; canDecide: boolean; canEdit: boolean; mine: boolean; fields: Record<string, string>; decidedBy: string | null;
}) {
  const router = useRouter();
  const { run, pending } = useRun();
  const [mode, setMode] = useState<"idle" | "reject" | "edit">("idle");
  const [note, setNote] = useState("");
  const [err, setErr] = useState("");
  const [edit, setEdit] = useState(fields);
  const done = () => { setMode("idle"); router.refresh(); };

  if (!canDecide) {
    return (
      <section className="panel" aria-labelledby="h-dec"><div className="panel-h"><h2 className="h2" id="h-dec">Decision</h2></div>
        <div className="pad stack">
          <b>{status === "approved" || status === "rejected" ? `${DONE[status]} by ${decidedBy ?? "a lead"}` : DONE[status]}</b>
          {status === "pending" && mine && <><span className="small muted">You can’t approve your own work. Another marketing lead or the owner will decide.</span>
            <div className="row"><button type="button" className="btn ghost sm" disabled={pending} onClick={() => run(A.withdraw({ approvalId: id }), { onOk: done })}>Withdraw</button></div></>}
        </div>
      </section>
    );
  }
  const approve = () => run(A.decide({ approvalId: id, decision: "approve" }), { onOk: done, onFail: (r) => setErr(r.error) });
  const reject = () => {
    if (!note.trim()) { setErr("Say why, so they can fix it."); document.getElementById("note")?.focus(); return; }
    return run(A.decide({ approvalId: id, decision: "reject", note }), { onOk: done, onFail: (r) => setErr(r.error) });
  };
  const editApprove = () => run(A.decide({ approvalId: id, decision: "edit_approve", editedPayload: edit, note: note.trim() || null }), { onOk: done, onFail: (r) => setErr(r.error) });

  return (
    <section className="panel" aria-labelledby="h-dec"><div className="panel-h"><h2 className="h2" id="h-dec">Your decision</h2></div>
      <div className="pad stack">
        {mode === "idle" && (
          <div className="row">
            <button type="button" className="btn lime" disabled={pending} aria-busy={pending} onClick={approve}>Approve</button>
            {canEdit && <button type="button" className="btn ghost" disabled={pending} onClick={() => { setErr(""); setMode("edit"); }}>Edit and approve</button>}
            <button type="button" className="btn ghost" disabled={pending} onClick={() => { setErr(""); setMode("reject"); }}>Send back</button>
          </div>
        )}
        {mode === "edit" && Object.keys(edit).map((k) => (
          <div className="field" key={k}>
            <label htmlFor={`f-${k}`}>{k}</label>
            <textarea id={`f-${k}`} className="input" rows={3} value={edit[k]} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} />
          </div>
        ))}
        {mode !== "idle" && (
          <div className="field">
            <label htmlFor="note">{mode === "reject" ? "What needs to change" : "Note (optional)"}</label>
            <textarea id="note" className="input" rows={3} maxLength={2000} value={note} onChange={(e) => { setNote(e.target.value); setErr(""); }} aria-invalid={!!err} aria-describedby={err ? "note-e" : undefined} />
          </div>
        )}
        {err && <p className="ferr" id="note-e" role="alert">{err}</p>}
        {mode !== "idle" && (
          <div className="row">
            <button type="button" className={"btn " + (mode === "reject" ? "danger" : "lime")} disabled={pending} aria-busy={pending} onClick={mode === "reject" ? reject : editApprove}>{mode === "reject" ? "Send back" : "Save and approve"}</button>
            <button type="button" className="btn ghost" onClick={() => { setMode("idle"); setErr(""); }}>Cancel</button>
          </div>
        )}
        <span className="small muted">They’re told as soon as you decide. Every decision is logged.</span>
      </div>
    </section>
  );
}
