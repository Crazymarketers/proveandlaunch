"use client";
/** "After the meeting": how it went, what the buyer said and notes, saved to the lead (shared by 3.12 and 3.13). */

import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { logMeetingOutcome } from "../workspace-actions";

const HOW: [string, string][] = [["went_well", "Went well"], ["needs_follow_up", "Needs follow-up"], ["not_a_fit", "Not a fit"], ["no_show", "No-show"]];
const BUYER: [string, string][] = [["interested", "Interested"], ["too_expensive", "Too expensive"], ["not_now", "Not now"], ["wrong_fit", "Wrong fit"]];

/** Records a meeting's outcome once it has started. Outcomes feed Learning. */
export function OutcomeForm({ meetingId, started, readOnly, onSaved }: { meetingId: string; started: boolean; readOnly?: boolean; onSaved?: () => void }) {
  const { run, pending } = useRun();
  const [how, setHow] = useState<string | null>(null);
  const [buyer, setBuyer] = useState<string | null>(null);
  const [notes, setNotes] = useState("");
  if (!started) return <p className="small muted">You can log how it went once the meeting has started.</p>;
  return (
    <div className="stack s8">
      <div className="field"><span className="flabel">How did it go?</span><div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
        {HOW.map(([k, l]) => <button key={k} type="button" className={"chip" + (how === k ? " on" : "")} aria-pressed={how === k} onClick={() => setHow(k)}>{l}</button>)}</div></div>
      <div className="field"><span className="flabel">What the buyer said</span><div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
        {BUYER.map(([k, l]) => <button key={k} type="button" className={"chip" + (buyer === k ? " on" : "")} aria-pressed={buyer === k} onClick={() => setBuyer(buyer === k ? null : k)}>{l}</button>)}</div>
        <span className="help">You confirm the outcome. It feeds the learning loop.</span></div>
      <div className="field"><label htmlFor={`mn-${meetingId}`}>Notes</label><textarea id={`mn-${meetingId}`} className="textarea" style={{ minHeight: 70 }} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} /></div>
      <button type="button" className="btn lime" style={{ alignSelf: "flex-start" }} disabled={pending || !how || readOnly}
        onClick={async () => { if (!(await run(logMeetingOutcome({ meetingId, outcome: how as "went_well", buyer: buyer as "interested" | null, notes })))) onSaved?.(); }}>Save outcome</button>
    </div>
  );
}
