/**
 * Live run progress (client): polls the experiment's status and shows each protocol stage.
 */
"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { Progress } from "@/products/prove/research";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { ago } from "@/shared/format";
import { cancelExperiment, experimentProgress } from "../../research/actions";
import { PrepareAndRun, type Phase } from "../PrepareAndRun";
import { WhatsHappening } from "../WhatsHappening";
import { LivingTable } from "../LivingTable";
import { statusTag } from "../status";

const POLL_MS = 5000;
const ACTIVE = new Set(["queued", "building_personas", "individual_evaluation", "group_discussion", "adversarial_review", "interviews", "synthesising"]);
/** What each protocol stage does, in plain words. */
const WHAT: Record<string, string> = {
  building_personas: "Building a simulated panel from your audience.",
  individual_evaluation: "Each persona judges alone first, so early voices can’t sway the rest.",
  group_discussion: "The panel discusses it over several rounds.",
  adversarial_review: "A critic challenges the leading conclusion and looks for weak evidence.",
  interviews: "Follow-up questions to selected personas.",
  synthesising: "Pulling it all into one result.",
};

/** Live progress. Polls every 5 seconds while the run is going (paused while the tab is hidden), then stops. */
export function LiveProgress({ initial, canApprove }: { initial: Progress; canApprove: boolean }) {
  const [p, setP] = useState(initial);
  const [err, setErr] = useState("");
  const [phase, setPhase] = useState<Phase | null>(null);
  const { ask, dialog } = useConfirm();
  // A fresh server render (after a revalidate) brings newer progress: take it (React's "adjust state on prop change").
  const [seen, setSeen] = useState(initial);
  if (initial !== seen) { setSeen(initial); setP(initial); }
  /** The run was accepted: fetch where it is now, so this page swaps to live progress without a reload. */
  const started = useCallback(async () => {
    const r = await experimentProgress(initial.id).catch(() => null);
    if (r?.ok) setP(r.data); else setP((cur) => ({ ...cur, status: "queued" }));
  }, [initial.id]);
  const active = ACTIVE.has(p.status);
  const beforeRun = p.status === "draft" || p.status === "preparing" || p.status === "awaiting_approval";
  const ended = p.status === "failed" || p.status === "cancelled";

  useEffect(() => {
    if (!active) return;
    let stop = false;
    const tick = async () => {
      if (document.hidden) return;
      const r = await experimentProgress(p.id).catch(() => null);
      if (stop) return;
      if (r?.ok) { setP(r.data); setErr(""); } else setErr("We lost touch with the run for a moment. It keeps going; this page will catch up.");
    };
    const t = setInterval(tick, POLL_MS);
    return () => { stop = true; clearInterval(t); };
  }, [active, p.id]);

  const stop = () => ask({ title: "Stop this experiment?", description: "The run stops and can’t be resumed. You can run it again from the start later.", verb: "Stop experiment", danger: true },
    async () => { const r = await cancelExperiment(p.id).catch(() => ({ ok: false as const, error: "That didn’t go through. Try again." })); if (!r.ok) return r.error; setP({ ...p, ...r.data }); });

  return (
    <div className="stack s16">
      <div className="ti-h">
        <div><span className="eyebrow">{p.modelName} model · Experiment</span><h1>{p.status === "complete" ? "Results are ready" : p.status === "failed" ? (p.ran ? "The run couldn’t finish" : "The focus group couldn’t be built") : p.status === "cancelled" ? "Experiment stopped" : p.status === "draft" ? "Not started yet" : p.status === "preparing" ? "Building the focus group" : p.status === "awaiting_approval" ? (phase === "cost" ? "Ready to run" : "Waiting for approval") : "Running your test"}</h1>
          <p>{p.briefPreview}</p></div>
        <span className="row" style={{ gap: 6 }}>
          <Link className="btn" href="/marketing/experiments">All experiments</Link>
          {p.resultsReady && <Link className="btn lime" href={`/marketing/experiments/${p.id}/results`}>See results →</Link>}
        </span>
      </div>

      {p.status === "failed" && p.error && <p className="ferr" role="alert" style={{ margin: 0 }}>{p.error}</p>}

      {/* A stopped or failed experiment can be tried again right here: its brief, and its group if approved, are kept. */}
      {(beforeRun || ended) && <section className="panel pad"><PrepareAndRun key={ended ? p.status : "before"} id={p.id} status={p.status} ran={p.ran} canApprove={canApprove} onPhase={setPhase} onStarted={started} /></section>}

      <section className="panel pad stack s16" aria-labelledby="pr-h">
        <div className="row between"><h2 className="h2" id="pr-h">Progress</h2>{statusTag(p.status, p.label)}</div>
        {active && <LivingTable id={p.id} status={p.status} />}
        <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={p.percent} aria-label="Experiment progress"
          style={{ height: 8, background: "#EFEEE9", borderRadius: 4, overflow: "hidden" }}><span style={{ display: "block", height: "100%", width: `${p.percent}%`, background: "#111" }} /></div>
        <ol className="list" style={{ listStyle: "none", margin: 0, padding: 0 }} aria-live="polite">
          {p.stages.map((s, i) => (
            <li key={s.key} className="li" aria-current={s.state === "now" ? "step" : undefined}>
              <span className={"st " + (s.state === "done" ? "ok" : s.state === "now" ? "warn" : "off")} aria-hidden="true" />
              <span className="grow"><b>{i + 1}. {s.label}</b><small>{WHAT[s.key]}</small></span>
              <span className="small muted">{s.state === "done" ? "Done" : s.state === "now" ? "Now" : "Next"}</span>
            </li>))}
        </ol>
        {err && <p className="ferr" role="alert">{err}</p>}
        <div className="row"><span className="small muted">Updated {ago(p.updatedAt)}</span><span className="sp" />
          {active && <button type="button" className="btn ghost" onClick={stop}>Stop experiment</button>}</div>
      </section>
      {/* Before a run, and after one stopped, PrepareAndRun carries the panel; otherwise it sits under the progress. */}
      {!beforeRun && !ended && <WhatsHappening id={p.id} refreshKey={`${p.status}:${p.percent}`} />}
      {dialog}
    </div>
  );
}
