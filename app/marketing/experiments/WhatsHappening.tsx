/**
 * "What's happening" panel (client): what is going on behind an experiment, live.
 */
"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import type { Activity, ActivityFile, ActivityLine, ActivityStep } from "@/products/prove/research";
import { experimentActivity } from "../research/actions";

const POLL_MS = 4000;
/** Faster while the focus group is being built, so each step shows as it happens. */
const LIVE_POLL_MS = 2000;

const STEP_TAG: Record<ActivityStep["state"], [string, string]> = {
  done: ["ok", "Done"], now: ["lime", "Working"], waiting: ["ghost", "Next"], failed: ["alert", "Stopped"], skipped: ["ghost", "Skipped"],
};
const FILE_TAG: Record<ActivityFile["state"], [string, string]> = {
  ready: ["ok", "Ready"], checking: ["lime", "Looking now"], waiting: ["ghost", "In line"], uploading: ["alert", "Not uploaded"],
  refused: ["alert", "Can’t use"], missing: ["alert", "Deleted"], not_checked: ["ghost", "Not looked at"],
};
const KIND = { image: "Picture", video: "Video", audio: "Sound" } as const;
const at = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** The background worker's turn, in plain words. */
function jobLine(j: NonNullable<Activity["job"]>): string {
  const due = j.nextAt && new Date(j.nextAt).getTime() > Date.now() ? ` at about ${at(j.nextAt)}` : "";
  if (j.state === "working") return `Working on it now${j.attempt > 1 ? ` (try ${j.attempt} of ${j.maxAttempts})` : ""}.`;
  if (j.state === "retrying") return `The last try didn’t work. Trying again${due || " shortly"} (try ${j.attempt + 1} of ${j.maxAttempts}).`;
  if (j.state === "gave_up") return `It stopped after ${j.attempt} tries.`;
  return `Waiting for its turn${due}. Background work starts every few minutes.`;
}

/** How far building the focus group has got, 0–100, from the live log (evidence is the first fifth). */
function buildPercent(log: ActivityLine[]): number {
  const last = [...log].reverse().find((l) => l.total);
  if (log.some((l) => l.step === "ready")) return 100;
  if (last?.total) return Math.round(20 + 80 * ((last.done ?? 0) / last.total));
  return log.length ? 10 : 2;
}

/**
 * The live feed while the focus group is built: each step slides in as it happens (still for people who turn off
 * motion), a bar with real counts, and an honest line when it's waiting to start or has gone quiet.
 */
function BuildFeed({ a }: { a: Activity }) {
  const preparing = a.status === "preparing";
  const quiet = a.quiet;
  const pct = buildPercent(a.log);
  return (
    <div className="stack s8">
      <div className="row" style={{ gap: 8, alignItems: "center" }}>
        {preparing && !quiet && <span className="pulse" aria-hidden="true" />}
        <span className="eyebrow">Building your focus group</span>
      </div>
      <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label="Focus group progress"
        style={{ height: 8, background: "#EFEEE9", borderRadius: 4, overflow: "hidden" }}>
        <span style={{ display: "block", height: "100%", width: `${pct}%`, background: "#111", transition: "width .4s ease-out" }} /></div>
      {preparing && !a.log.length && <p className="small" role="status" style={{ margin: 0 }}>
        Starting… usually within a minute. <span className="typing" aria-hidden="true"><i /><i /><i /></span></p>}
      {a.log.length > 0 && <ol className="feed small" aria-label="What we’ve done so far" aria-live="polite"
        style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}>
        {a.log.map((l, i) => (
          <li key={`${l.at}-${i}`} className="row" style={{ gap: 8, alignItems: "baseline" }}>
            <span className="muted mono" style={{ minWidth: 64 }}>{at(l.at)}</span>
            <span className="grow" style={{ minWidth: 0 }}>{i === a.log.length - 1 && preparing ? <b>{l.text}</b> : l.text}</span>
          </li>))}
      </ol>}
      {quiet && <p className="small" role="status" style={{ margin: 0 }}>This is taking longer than usual. It keeps going in the background, so you can leave this page and come back.</p>}
    </div>
  );
}

/**
 * Every step from saving to results with its state, each file and whether it has been looked at, and when the
 * background work next runs. Looks again every few seconds while something is happening (not while the tab is
 * hidden), and straight away when `refreshKey` changes (the screen moved on). Read-only: the server decides everything.
 */
export function WhatsHappening({ id, refreshKey }: { id: string; refreshKey?: string }) {
  const [a, setA] = useState<Activity | null>(null);
  const [err, setErr] = useState("");
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let live = true;
    experimentActivity(id).then((r) => { if (!live) return; if (r.ok) { setA(r.data); setErr(""); } else setErr(r.error); })
      .catch(() => { if (live) setErr("We couldn’t check just now. We’ll try again in a moment."); });
    return () => { live = false; };
  }, [id, refreshKey, tick]);
  useEffect(() => {
    if (a?.final) return;
    const t = setInterval(() => { if (!document.hidden) setTick((n) => n + 1); }, a?.status === "preparing" ? LIVE_POLL_MS : POLL_MS);
    return () => clearInterval(t);
  }, [a?.final, a?.status]);

  return (
    <section className="panel" aria-labelledby={`wh-${id}`}>
      <div className="panel-h"><h3 className="h3" id={`wh-${id}`} style={{ margin: 0 }}>What’s happening</h3>
        {a && <span className="small muted" aria-live="off">Updated {at(a.updatedAt)}</span>}</div>
      <div className="pad stack s12">
        {!a && !err && <p className="small muted" role="status" style={{ margin: 0 }}>Checking…</p>}
        {err && <p className="small" role="status" style={{ margin: 0 }}>{err}</p>}
        {a && <>
          <div className="notice lime" role="status"><span className="grow"><b>Your next step:</b> {a.next}</span>
            {a.restart && <Link className="btn" href={`/marketing/research/new?from=${encodeURIComponent(id)}`}>Start again with this brief</Link>}</div>
          <ol aria-label="Steps" style={{ listStyle: "none", margin: 0, padding: 0 }} className="stack s8">
            {a.steps.map((s) => (
              <li key={s.key} className="row" style={{ gap: 10, alignItems: "flex-start", flexWrap: "wrap" }} aria-current={s.state === "now" ? "step" : undefined}>
                <span className={`tag ${STEP_TAG[s.state][0]}`} style={{ minWidth: 76, justifyContent: "center" }}>{STEP_TAG[s.state][1]}</span>
                <span className="grow" style={{ minWidth: 0 }}><b>{s.label}</b>{s.detail && <span className="small muted" style={{ display: "block" }}>{s.detail}</span>}</span>
              </li>))}
          </ol>
          {(a.status === "preparing" || a.log.length > 0) && <BuildFeed a={a} />}
          {a.files.length > 0 && <div className="stack s8">
            <span className="eyebrow">Your files</span>
            <ul style={{ listStyle: "none", margin: 0, padding: 0 }} className="stack s8">
              {a.files.map((f, i) => (
                <li key={i} className="row" style={{ gap: 10, alignItems: "flex-start", flexWrap: "wrap" }}>
                  <span className={`tag ${FILE_TAG[f.state][0]}`} style={{ minWidth: 76, justifyContent: "center" }}>{FILE_TAG[f.state][1]}</span>
                  <span className="grow small">{KIND[f.kind]} {i + 1}{f.detail && <span className="muted"> · {f.detail}</span>}</span>
                </li>))}
            </ul>
          </div>}
          {a.job && <p className="small" role="status" style={{ margin: 0 }}>{jobLine(a.job)}</p>}
        </>}
      </div>
    </section>
  );
}
