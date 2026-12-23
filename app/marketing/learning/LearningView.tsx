/**
 * Learning page view: the loop map, prediction vs reality, track record, signal sources and what changed.
 */

import Link from "next/link";
import type { LearningPage } from "@/products/prove/learning/view";
import { num, shortDate, when } from "@/shared/format";
import { EmptyState } from "@/components/ui/States";
import { LearningLabel } from "@/components/learning/LearningLabel";
import { ManualSignalForm } from "./ManualSignalForm";

const STATE_TEXT = { has_data: "Has data", waiting: "Waiting", not_used: "Not used" } as const;
const STAGE_TONE = { has_data: "tag ink", waiting: "tag ghost", not_used: "tag ghost muted" } as const;
const LABEL_TONE = { match: "tag ok", partial: "tag lime", miss: "tag alert", waiting: "tag ghost", not_used: "tag ghost" } as const;

/** The Learning page body, from learningPage() (aggregates only). */
export function LearningView({ p }: { p: LearningPage }) {
  const sel = p.selected;
  const manualHere = sel?.manual.allowed && p.canRecordSignal;

  return (
    <>
      <div className="ph">
        <div className="ph-l">
          <span className="eyebrow">Test it · sell it · learn from it</span>
          <h1 className="display d-m">Learning</h1>
          <p className="lede">What the research predicted, what really happened, and what changed because of it.</p>
        </div>
        <div className="ph-r">
          {manualHere ? <a className="btn lime" href="#manual">Log a post-launch result</a> : <Link className="btn lime" href="/marketing/research">Run an experiment</Link>}
        </div>
      </div>
      <LearningLabel />

      {!p.experiments.length ? (
        <EmptyState title="Nothing to learn from yet"
          line="Once an experiment finishes, it appears here. As sales and ads report back, you’ll see how its predictions held up and what changed in your personas."
          action={<Link className="btn ghost sm" href="/marketing/research">Open research</Link>} />
      ) : (
        <>
          <LoopMap p={p} selectedId={sel?.experimentId ?? null} />
          {sel && <Prediction sel={sel} />}
          {sel && sel.creatives.rows.length > 0 && <AdByAd sel={sel} />}
          <div className="g2">
            <TrackRecord rows={p.trackRecord} />
            <Sources rows={p.sources} />
          </div>
          <Learned p={p} />
          {sel?.manual.allowed && (
            <section className="panel" id="manual" aria-labelledby="manual-h">
              <div className="panel-h"><h2 className="h2" id="manual-h">Post-launch results for this experiment</h2><span className="tag ghost">{sel.modelName}</span></div>
              <div className="pad stack">
                <p className="small muted">No integration reports these for {sel.modelName.toLowerCase()} experiments, so a marketing lead logs them here. The latest entry counts.</p>
                {p.canRecordSignal ? <ManualSignalForm experimentId={sel.experimentId} /> : <p className="small">Only a marketing lead or the owner can log results. You can see them below.</p>}
                {sel.manual.entries.length ? (
                  <div className="tbl-wrap" role="region" aria-label="Logged post-launch results" tabIndex={0}><table className="tbl">
                    <caption className="sr-only">Logged post-launch results</caption>
                    <thead><tr><th scope="col">Date</th><th scope="col">What</th><th scope="col">What happened</th><th scope="col" className="r">Number</th></tr></thead>
                    <tbody>{sel.manual.entries.map((e) => (
                      <tr key={e.id}><td>{shortDate(e.observedAt)}</td><td>{e.dimension === "price_accepted" ? "Price accepted" : "Best market"}</td>
                        <td className="nm">{e.actual}<small>{e.observation}</small></td><td className="r num">{e.value === null ? "—" : `${num(e.value)}${e.metric ? ` ${e.metric}` : ""}`}</td></tr>
                    ))}</tbody>
                  </table></div>
                ) : <p className="small muted">Nothing logged yet.</p>}
              </div>
            </section>
          )}
        </>
      )}
    </>
  );
}

function LoopMap({ p, selectedId }: { p: LearningPage; selectedId: string | null }) {
  return (
    <section className="panel" aria-labelledby="loop-h">
      <div className="panel-h"><h2 className="h2" id="loop-h">Where each experiment is in the loop</h2><span className="small muted">✓ has data · outlined: waiting</span></div>
      <div className="list">
        {p.experiments.map((e) => (
          <div key={e.experimentId} className="li" style={{ flexWrap: "wrap", gap: 12 }}>
            <span className="grow" style={{ minWidth: 220 }}>
              <Link href={`/marketing/learning?experiment=${e.experimentId}`} aria-current={e.experimentId === selectedId ? "true" : undefined}><b>{e.name}</b></Link>
              <small>{e.modelName}{e.lastSignalAt ? ` · last result ${when(e.lastSignalAt)}` : ""}</small>
            </span>
            <ol aria-label={`Loop stages for ${e.name}`} style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
              {e.stages.map((s, i) => (
                <li key={s.key} style={{ display: "contents" }}>
                  {i > 0 && <span className="muted" aria-hidden="true">→</span>}
                  <span className={STAGE_TONE[s.state]}>{s.state === "has_data" ? "✓ " : ""}{s.label}<span className="sr-only">: {STATE_TEXT[s.state]}</span></span>
                </li>
              ))}
            </ol>
          </div>
        ))}
      </div>
    </section>
  );
}

function Prediction({ sel }: { sel: NonNullable<LearningPage["selected"]> }) {
  return (
    <section className="panel" aria-labelledby="pvr-h" id="prediction">
      <div className="panel-h"><h2 className="h2" id="pvr-h">Prediction vs reality</h2><span className="small muted">{sel.name}</span></div>
      {!sel.insight.hidden && sel.insight.headline && (
        <div className="pad"><p className="small"><b>What sales heard:</b> {sel.insight.headline}, across {num(sel.insight.leadsTagged)} leads. Summaries only; no single call is shown.</p></div>
      )}
      <div className="tbl-wrap" role="region" aria-label="Prediction vs reality" tabIndex={0}><table className="tbl">
        <caption className="sr-only">What the model predicted next to what actually happened</caption>
        <thead><tr><th scope="col">Question</th><th scope="col">Predicted</th><th scope="col">What happened</th><th scope="col">Result</th></tr></thead>
        <tbody>{sel.rows.map((r) => (
          <tr key={r.dimension}>
            <td className="nm">{r.dimensionLabel}</td>
            <td>{r.predicted ?? <span className="muted">—</span>}</td>
            <td>{r.actual ?? <span className="muted">Not enough results yet</span>}<small>Based on {r.basedOn}</small></td>
            <td><span className={LABEL_TONE[r.label]}>{r.labelText}</span></td>
          </tr>
        ))}</tbody>
      </table></div>
      <div className="pad"><p className="tiny muted">A row is scored once there are at least 20 contacted leads (or 1,000 ad impressions). Before that it shows what has come in so far.</p></div>
    </section>
  );
}

const FORMAT_TEXT: Record<string, string> = { image: "Picture", video: "Video", audio: "Sound", video_script: "Video script", text: "Text" };
const pct = (x: number) => `${(x * 100).toFixed(x < 0.1 ? 2 : 1)}%`;

/** Ad tests only: each ad the test judged, next to its real ad results (aggregates; scored from 1,000 impressions). */
export function AdByAd({ sel }: { sel: NonNullable<LearningPage["selected"]> }) {
  const { rows, summary } = sel.creatives;
  const line = summary.winner === null
    ? `${summary.counted} of ${rows.length} ads have enough real results so far. A winner is named once two ads have 1,000 impressions each.`
    : `“${summary.winner}” got the best real click rate. The test ${summary.testPicked ? "picked it first" : "did not pick it first"}${summary.expertPicked === null ? "" : `, and the expert review ${summary.expertPicked ? "rated it highest" : "did not rate it highest"}`}.`;
  return (
    <section className="panel" aria-labelledby="ad-real-h">
      <div className="panel-h"><h2 className="h2" id="ad-real-h">Ad by ad: predicted vs real</h2><span className="small muted">{sel.name}</span></div>
      <div className="pad"><p className="small">{line}</p></div>
      <div className="tbl-wrap" role="region" aria-label="Ad by ad: predicted vs real" tabIndex={0}><table className="tbl">
        <caption className="sr-only">Each ad’s predicted rank and scores next to its real impressions, clicks and click rate</caption>
        <thead><tr><th scope="col">Ad</th><th scope="col">Predicted</th><th scope="col">Audience score</th><th scope="col">Expert review</th><th scope="col">Impressions</th><th scope="col">Click rate</th><th scope="col">Real rank</th></tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.adId}>
            <td className="nm">{r.label}<small>{FORMAT_TEXT[r.format] ?? "Ad"}{r.hasFile ? " · we looked at and listened to the file" : ""}</small></td>
            <td>#{r.predictedRank}</td>
            <td>{Math.round(r.audienceScore)}</td>
            <td>{r.expertScore === null ? <span className="muted">—</span> : Math.round(r.expertScore)}</td>
            <td>{num(r.impressions)}</td>
            <td>{r.ctr === null ? <span className="muted">Not enough yet</span> : pct(r.ctr)}</td>
            <td>{r.actualRank === null ? <span className="muted">—</span> : `#${r.actualRank}`}</td>
          </tr>
        ))}</tbody>
      </table></div>
      <div className="pad"><p className="tiny muted">An ad counts once it has 1,000 impressions. These results stay with your business and help the test learn which ads really work.</p></div>
    </section>
  );
}

function TrackRecord({ rows }: { rows: LearningPage["trackRecord"] }) {
  return (
    <section className="panel" aria-labelledby="tr-h">
      <div className="panel-h"><h2 className="h2" id="tr-h">Track record for your company</h2></div>
      <div className="pad stack">
        {rows.map((r) => (
          <div key={r.modelType} className="stack" style={{ gap: 6 }}>
            <div className="hbar"><span>{r.modelName}</span><div className="bar lime" aria-hidden="true"><span style={{ width: r.total ? `${Math.round((r.matched / r.total) * 100)}%` : "0%" }} /></div><span className="num">{r.total ? `${r.matched}/${r.total}` : "—"}</span></div>
            <span className="small muted">{r.line}{r.series.length > 1 ? ` · ${r.series.map((s) => `${s.month}: ${s.matched}/${s.total}`).join(", ")}` : ""}</span>
          </div>
        ))}
        <p className="tiny muted">New results show this line next to their confidence, so you know how far to trust them.</p>
      </div>
    </section>
  );
}

function Sources({ rows }: { rows: LearningPage["sources"] }) {
  return (
    <section className="panel" aria-labelledby="src-h">
      <div className="panel-h"><h2 className="h2" id="src-h">Data feeding the loop</h2></div>
      <div className="tbl-wrap" role="region" aria-label="Data feeding the loop" tabIndex={0}><table className="tbl">
        <caption className="sr-only">Results counted by source, and when each last came in</caption>
        <thead><tr><th scope="col">Source</th><th scope="col" className="r">Count</th><th scope="col">Last synced</th></tr></thead>
        <tbody>{rows.map((s) => (
          <tr key={s.source}><td className="nm">{s.label}</td><td className="r num">{num(s.count)}</td><td>{s.lastSyncedAt ? when(s.lastSyncedAt) : <span className="muted">Nothing yet</span>}</td></tr>
        ))}</tbody>
      </table></div>
      <div className="pad"><p className="tiny muted">New results are counted every 5 minutes.</p></div>
    </section>
  );
}

function Learned({ p }: { p: LearningPage }) {
  const rows = p.selected ? p.selected.changes.map((c) => ({ ...c, experimentId: p.selected!.experimentId, experimentName: p.selected!.name })) : p.changes;
  return (
    <section className="panel" aria-labelledby="ch-h">
      <div className="panel-h"><h2 className="h2" id="ch-h">What we learned</h2></div>
      <div className="list">
        {rows.map((c) => (
          <div key={c.id} className="li">
            <span className="grow"><b>{c.text}</b><small>From {c.basedOn}{c.experimentName ? " · " : ""}{c.experimentId && c.experimentName ? <Link href={`/marketing/learning?experiment=${c.experimentId}#prediction`}>{c.experimentName}</Link> : null}</small></span>
            <span className="tiny muted">{when(c.at)}</span>
          </div>
        ))}
        {!rows.length && <div className="empty"><h3 className="h2">No changes yet</h3><span className="small" style={{ maxWidth: 440 }}>When real results confirm or contradict a prediction, or customers’ own words are added to your personas, it’s listed here with what it came from.</span></div>}
      </div>
    </section>
  );
}

