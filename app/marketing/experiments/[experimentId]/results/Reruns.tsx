/**
 * Rerun with an improvement (client): pick one, two or all three improvements and a focus group, see what it costs,
 * and start it (the owner or a lead) or ask for it (a marketing member). Below, every rerun so far as Version B, C,
 * D with its estimate next to what really happened. The server re-checks the permission, the estimate and every limit.
 */
"use client";
import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { RerunPanel } from "@/products/prove/research/reruns";
import { decideRerun, startRerun } from "../actions";

type Group = "same" | "new" | "saved";

/**
 * The rerun panel on results: try an improvement on the same, a new or a saved focus group, with the estimate shown
 * first.
 */
export function Reruns({ experimentId, panel }: { experimentId: string; panel: RerunPanel }) {
  const router = useRouter();
  const [ranks, setRanks] = useState<number[]>(panel.improvements.map((x) => x.rank));
  const [group, setGroup] = useState<Group>(panel.credits.same === null ? "new" : "same");
  const [saved, setSaved] = useState<string>(panel.savedGroups[0]?.experimentId ?? "");
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const perRun = group === "same" ? panel.credits.same : group === "saved" ? (panel.credits.saved[saved] ?? null) : 0;
  const credits = perRun === null ? null : perRun * (group === "new" ? 0 : ranks.length);
  const canAct = panel.can.start || panel.can.ask;
  const label = ranks.length === panel.improvements.length && ranks.length > 1 ? `all ${ranks.length === 3 ? "three" : "two"}` : ranks.length === 1 ? "this change" : `${ranks.length} changes`;

  const run = () => start(async () => {
    setErr(null); setNote(null);
    if (credits === null) { setErr("Pick a focus group that can be used."); return; }
    const r = await startRerun(experimentId, { ranks, group, ...(group === "saved" ? { savedFrom: saved } : {}), acceptedCredits: credits });
    if (!r.ok) { setErr(r.error); return; }
    setNote(r.message);
    router.refresh();
  });
  const decide = (rerunId: string, ok: boolean, cost: number | null) => start(async () => {
    setErr(null); setNote(null);
    if (ok && cost === null) { setErr("That focus group can’t be used any more. Choose “Don’t run” and ask again."); return; }
    const r = await decideRerun(experimentId, rerunId, { start: ok, acceptedCredits: ok ? cost ?? 0 : 0 });
    if (!r.ok) { setErr(r.error); return; }
    setNote(r.message);
    router.refresh();
  });

  if (!panel.improvements.length && !panel.reruns.length) return null;
  return (
    <section className="panel" aria-labelledby="rerun-h">
      <div className="panel-h"><h2 className="h2" id="rerun-h">Rerun with an improvement</h2><span className="tag">One run per change</span></div>
      {panel.improvements.length > 0 && canAct && (
        <form className="pad stack" onSubmit={(e) => { e.preventDefault(); run(); }} noValidate>
          <fieldset className="stack s8" style={{ border: 0, padding: 0, margin: 0 }}>
            <legend className="flabel">Changes to try</legend>
            {panel.improvements.map((x) => (
              <label key={x.rank} className="row" style={{ gap: 8, alignItems: "flex-start", minHeight: 44, flexWrap: "nowrap" }}>
                <input type="checkbox" checked={ranks.includes(x.rank)} onChange={(e) => setRanks(e.target.checked ? [...ranks, x.rank].sort((a, b) => a - b) : ranks.filter((r) => r !== x.rank))} />
                <span className="grow small"><b>{x.change}</b>{x.forecast.expected > x.forecast.now ? ` · estimate ${x.forecast.now}% → about ${x.forecast.expected}%` : ""}</span>
              </label>
            ))}
          </fieldset>
          <fieldset className="stack s8" style={{ border: 0, padding: 0, margin: 0 }}>
            <legend className="flabel">Focus group</legend>
            <label className="row" style={{ gap: 8, minHeight: 44, flexWrap: "nowrap", alignItems: "flex-start" }}><input type="radio" name="group" checked={group === "same"} disabled={panel.credits.same === null} onChange={() => setGroup("same")} />
              <span className="small" style={{ flex: 1, minWidth: 0 }}><b>Same focus group</b> · a fair before-and-after, runs straight away</span></label>
            <label className="row" style={{ gap: 8, minHeight: 44, flexWrap: "nowrap", alignItems: "flex-start" }}><input type="radio" name="group" checked={group === "new"} onChange={() => setGroup("new")} />
              <span className="small" style={{ flex: 1, minWidth: 0 }}><b>A new focus group</b> · built again from the changed brief, approved before it runs</span></label>
            <label className="row" style={{ gap: 8, minHeight: 44, flexWrap: "nowrap", alignItems: "flex-start" }}><input type="radio" name="group" checked={group === "saved"} disabled={!panel.savedGroups.length} onChange={() => setGroup("saved")} />
              <span className="small" style={{ flex: 1, minWidth: 0 }}><b>Another saved focus group</b>{panel.savedGroups.length ? "" : " · none saved yet"}</span></label>
            {group === "saved" && panel.savedGroups.length > 0 && (
              <div className="field"><label className="flabel" htmlFor="saved-group">Saved focus group</label>
                <select id="saved-group" className="select" value={saved} onChange={(e) => setSaved(e.target.value)}>
                  {panel.savedGroups.map((g) => <option key={g.experimentId} value={g.experimentId}>{g.label} · {g.people} people</option>)}
                </select></div>
            )}
          </fieldset>
          <div className="notice"><span>{group === "new"
            ? "Nothing is charged now. You’ll see the cost when the new focus group is approved."
            : credits === null ? "This focus group can’t be used for this experiment." : <>{ranks.length} {ranks.length === 1 ? "run" : "runs"}: <b>up to {credits} credits</b>, held when it starts. Unused credits come back.</>}</span></div>
          {err && <div className="notice alert" role="alert">{err}</div>}
          {note && <div className="notice" role="status">{note}</div>}
          <div className="row">
            <button type="submit" className="btn lime" disabled={pending || ranks.length === 0 || credits === null}>
              {pending ? "Starting…" : panel.can.start ? `Rerun with ${label}` : `Ask to rerun with ${label}`}
            </button>
            {!panel.can.start && <span className="small muted">The owner or a marketing lead starts it.</span>}
          </div>
        </form>
      )}
      {panel.reruns.length > 0 && (
        <ul style={{ margin: 0, padding: 0, listStyle: "none" }} aria-label="Reruns so far">
          {panel.reruns.map((x) => (
            <li key={x.id} className="li" style={{ alignItems: "flex-start", flexWrap: "wrap" }}>
              <span className="tag">{x.version}</span>
              <span className="grow" style={{ minWidth: 0, flex: "1 1 220px" }}><b>{x.change}</b><small>{x.groupLabel} · {x.statusLabel}</small></span>
              <span className="stack s4" style={{ alignItems: "flex-end", textAlign: "right" }}>
                <span className="small">Estimate <b className="num">{x.forecast.expected}%</b> <span className="muted num">({x.forecast.low}–{x.forecast.high}%)</span></span>
                {x.actual !== null && <span className="small">Actual <b className="num">{x.actual}%</b></span>}
                {x.experimentId && x.status === "complete" && <Link className="btn ghost sm" href={`/marketing/experiments/${x.experimentId}/results`}>Open results</Link>}
                {x.experimentId && x.status === "awaiting_approval" && <Link className="btn ghost sm" href={`/marketing/experiments/${x.experimentId}`}>Review the new group</Link>}
                {x.status === "requested" && panel.can.start && !x.mine && (
                  <span className="row" style={{ gap: 6 }}>
                    <button type="button" className="btn lime sm" disabled={pending || x.cost === null} onClick={() => decide(x.id, true, x.cost)}>{x.cost ? `Start it for up to ${x.cost} credits` : "Start it"}</button>
                    <button type="button" className="btn ghost sm" disabled={pending} onClick={() => decide(x.id, false, null)}>Don’t run</button>
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
