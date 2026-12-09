"use client";
/**
 * "What's happening" panel (client): what is going on behind an experiment, live.
 */

import Link from "next/link";
import { useEffect, useState } from "react";
import type { Activity, ActivityFile, ActivityStep } from "@/modules/research";
import { experimentActivity } from "../research/actions";

const POLL_MS = 4000;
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
    const t = setInterval(() => { if (!document.hidden) setTick((n) => n + 1); }, POLL_MS);
    return () => clearInterval(t);
  }, [a?.final]);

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
