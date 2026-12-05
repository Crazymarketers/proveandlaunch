"use client";
/**
 * Desired-outcome round approval (client): choose which proposed changes to try and accept the cost.
 */

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { approveRound, stopOutcome } from "../actions";

type V = { id: string; leverLabel: string; change: string; proposal: string };

/**
 * The proposed round: each change can be edited or unticked. The estimate updates as changes are unticked, and the
 * server refuses the round if the estimate it works out differs from the one shown here.
 */
export function RoundApproval({ experimentId, goalId, round, variants, estimate, canApprove, canRun }: {
  experimentId: string; goalId: string; round: number; variants: V[]; estimate: number; canApprove: boolean; canRun: boolean;
}) {
  const router = useRouter();
  const perRun = variants.length ? Math.round(estimate / variants.length) : 0;
  const [keep, setKeep] = useState<string[]>(variants.map((v) => v.id));
  const [text, setText] = useState<Record<string, string>>(Object.fromEntries(variants.map((v) => [v.id, v.proposal])));
  const [err, setErr] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const credits = keep.length * perRun;
  const changed = Object.fromEntries(Object.entries(text).filter(([id, t]) => variants.find((v) => v.id === id)?.proposal !== t));
  const run = () => start(async () => {
    setErr(null);
    const r = await approveRound(experimentId, goalId, { round, keep, proposals: changed, acceptedCredits: credits });
    if (!r.ok) { setErr(r.error); return; }
    router.refresh();
  });
  const stop = () => start(async () => { const r = await stopOutcome(experimentId, goalId); if (!r.ok) setErr(r.error); router.refresh(); });
  return (
    <form className="panel" onSubmit={(e) => { e.preventDefault(); run(); }} noValidate aria-labelledby="round-h">
      <div className="panel-h"><h2 className="h2" id="round-h">Round {round}: proposed changes</h2><span className="tag">One run per change</span></div>
      <div className="pad stack">
        {variants.map((v) => (
          <div key={v.id} className="panel pad-s stack s8">
            <label className="row" style={{ gap: 8 }}>
              <input type="checkbox" checked={keep.includes(v.id)} disabled={!canApprove} onChange={(e) => setKeep(e.target.checked ? [...keep, v.id] : keep.filter((x) => x !== v.id))} />
              <span className="tag">{v.leverLabel}</span><b className="small">{v.change}</b>
            </label>
            <div className="field"><label className="flabel" htmlFor={`p-${v.id}`}>What to test</label>
              <textarea id={`p-${v.id}`} className="textarea" rows={2} maxLength={600} value={text[v.id]} disabled={!canApprove || !keep.includes(v.id)} onChange={(e) => setText({ ...text, [v.id]: e.target.value })} /></div>
          </div>
        ))}
        <div className="notice"><span>{keep.length} change{keep.length === 1 ? "" : "s"}, one run each: <b>up to {credits} credits</b>. Nothing runs or is charged until a marketing lead says yes.</span></div>
        {err && <div className="notice alert" role="alert">{err}</div>}
        <div className="row">
          {canApprove ? <button type="submit" className="btn lime" disabled={pending || keep.length === 0}>Run round {round} for up to {credits} credits</button>
            : <span className="small">Waiting for your marketing lead to approve this round.</span>}
          {canRun && <button type="button" className="btn ghost" disabled={pending} onClick={stop}>Stop here</button>}
        </div>
      </div>
    </form>
  );
}
