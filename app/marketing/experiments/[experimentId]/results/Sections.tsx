/**
 * The results page sections, in the order the marketing team reads them. Shared by the page and its print view, the
 * same for all four research models. Server components: plain text only (engine output is never rendered as HTML).
 */
import Link from "next/link";
import type { BusinessResult } from "@/products/prove/research/types";
import type { Insights } from "@/products/prove/research/insights";
import * as V from "@/products/prove/research/results-view";
import { SimulatedLabel } from "@/components/research/Disclaimer";

const LEVEL = { high: "High", medium: "Medium", low: "Low" } as const;
const pct = (n: number) => `${Math.round(n)}`;

/** 1. Verdict first: one sentence, confidence level and why. */
export function Verdict({ r, trackRecord }: { r: BusinessResult; trackRecord?: string | null }) {
  return (
    <section className="notice ink" aria-labelledby="verdict-h" style={{ flexDirection: "column", gap: 10, padding: "22px 24px" }}>
      <span className="eyebrow" id="verdict-h" style={{ color: "#D5F500" }}>Verdict</span>
      <p className="display d-m" style={{ margin: 0 }}>{r.verdict}</p>
      <div className="row" style={{ gap: 8 }}>
        <span className="tag lime">Confidence: {LEVEL[r.confidence.level]}</span>
        <span className="small" style={{ color: "#BDBDB3" }}>{r.runMetadata.personaCount} simulated personas · {r.runMetadata.rounds} round{r.runMetadata.rounds === 1 ? "" : "s"}</span>
      </div>
      <ul className="small" style={{ margin: 0, paddingLeft: 18, color: "#E6E6DE" }}>
        {r.confidence.reasons.map((x) => <li key={x}>{x}</li>)}
      </ul>
      {trackRecord && <span className="small" style={{ color: "#BDBDB3" }}>Track record: {trackRecord}</span>}
    </section>
  );
}

/** 2. Scoreboard: options or segments, ranked. */
export function Scoreboard({ r }: { r: BusinessResult }) {
  const rows = V.scoreboard(r);
  const kind = rows[0]?.kind === "option" ? "Option" : "Segment";
  return (
    <section className="panel" aria-labelledby="score-h">
      <div className="panel-h"><h2 className="h2" id="score-h">Scoreboard</h2><span className="tag">{kind}s ranked</span></div>
      <div className="pad stack">
        {rows.map((s) => (
          <div className="hbar" key={s.label}>
            <span><b className="num">{s.rank}.</b> {s.label}</span>
            <div className="bar" role="img" aria-label={`${s.label}: ${pct(s.score)} out of 100`}><span style={{ width: `${Math.max(2, Math.min(100, s.score))}%` }} /></div>
            <span className="num">{pct(s.score)}</span>
          </div>
        ))}
        <span className="tiny muted">Score out of 100, from {rows[0]?.n ?? 0} simulated personas each.</span>
      </div>
    </section>
  );
}

/** 3. Reactions: persona cards, filtered by segment, sentiment or objection. A card opens that persona's full reasoning. */
export function Reactions({ r, filters, base, interactive }: { r: BusinessResult; filters: V.Filters; base: string; interactive: boolean }) {
  const people = interactive ? V.filterPersonas(r, filters) : r.personaReactions;
  const f = V.facets(r);
  const any = !!(filters.segment || filters.sentiment || filters.objection);
  return (
    <section className="panel" aria-labelledby="react-h">
      <div className="panel-h"><h2 className="h2" id="react-h">Reactions</h2><span className="small muted">{people.length} of {r.personaReactions.length} personas shown</span></div>
      {interactive && (
        <form className="pad row" method="get" action={base} aria-label="Filter personas" style={{ borderBottom: "1px solid var(--line)" }}>
          {f.segments.length > 0 && (
            <div className="field"><label className="flabel" htmlFor="f-seg">Segment</label>
              <select id="f-seg" name="segment" className="select" defaultValue={filters.segment ?? ""}><option value="">All segments</option>{f.segments.map((s) => <option key={s}>{s}</option>)}</select></div>
          )}
          <div className="field"><label className="flabel" htmlFor="f-sent">Sentiment</label>
            <select id="f-sent" name="sentiment" className="select" defaultValue={filters.sentiment ?? ""}><option value="">Any sentiment</option>{V.SENTIMENTS.map((s) => <option key={s} value={s}>{V.SENTIMENT_LABELS[s]}</option>)}</select></div>
          {f.objections.length > 0 && (
            <div className="field"><label className="flabel" htmlFor="f-obj">Objection</label>
              <select id="f-obj" name="objection" className="select" defaultValue={filters.objection ?? ""}><option value="">Any objection</option>{f.objections.map((s) => <option key={s}>{s}</option>)}</select></div>
          )}
          <div className="row" style={{ alignSelf: "flex-end" }}>
            <button type="submit" className="btn sm">Filter</button>
            {any && <Link className="btn ghost sm" href={base}>Clear filters</Link>}
          </div>
        </form>
      )}
      {people.length === 0 ? (
        <div className="empty">
          <h3 className="h2">No personas match these filters</h3>
          <span className="small">Try another segment or sentiment, or clear the filters to see everyone.</span>
          <Link className="btn sm" href={base}>Clear filters</Link>
        </div>
      ) : (
        <ul className="pad" style={{ listStyle: "none", margin: 0, display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 260px), 1fr))" }}>
          {people.map((p) => (
            <li key={p.personaId} className="panel pad-s stack s8">
              <div className="row between"><SimulatedLabel kind="persona" /><span className={`tag ${V.SENTIMENT_OF[p.finalStance] === "positive" ? "ok" : V.SENTIMENT_OF[p.finalStance] === "negative" ? "alert" : ""}`}>{V.STANCE_LABELS[p.finalStance]}</span></div>
              <b className="small">{p.summary}</b>
              {p.segment && <span className="tiny muted">{p.segment}</span>}
              <span className="small"><span className="muted">First reaction:</span> {p.firstReaction}</span>
              <span className="small"><span className="muted">Final position:</span> {p.finalPosition}</span>
              <blockquote className="small" style={{ margin: 0, fontStyle: "italic" }}>“{p.quote}”</blockquote>
              {interactive && <Link className="btn ghost sm" href={`${V.filterHref(base, filters, {})}${any ? "&" : "?"}persona=${encodeURIComponent(p.personaId)}`} scroll={false}>Read reasoning<span className="sr-only"> of persona {p.personaId}</span></Link>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** 4. How opinion moved: before vs after discussion, or a timeline across rounds (Social reaction). */
export function OpinionShift({ r }: { r: BusinessResult }) {
  const rounds = V.opinionShift(r);
  return (
    <section className="panel" aria-labelledby="shift-h">
      <div className="panel-h"><h2 className="h2" id="shift-h">How opinion moved</h2>{rounds && rounds.length > 2 && <span className="tag">Timeline across rounds</span>}</div>
      {!rounds ? (
        <div className="pad small muted">This run didn’t record positions before and after the discussion.</div>
      ) : (
        <div className="pad stack">
          <div className="tbl-wrap" style={{ border: 0 }} role="region" aria-label="Positions by round" tabIndex={0}>
            <table className="tbl">
              <caption className="sr-only">Simulated personas by position, each round</caption>
              <thead><tr><th>Round</th><th className="r">Say yes</th><th className="r">Strong yes</th><th className="r">Yes</th><th className="r">Unsure</th><th className="r">No</th><th className="r">Strong no</th></tr></thead>
              <tbody>
                {rounds.map((x) => (
                  <tr key={x.round}><td>{x.label}</td><td className="r num"><b>{V.positivePercent(x)}%</b></td><td className="r num">{x.counts.strong_yes}</td><td className="r num">{x.counts.yes}</td><td className="r num">{x.counts.neutral}</td><td className="r num">{x.counts.no}</td><td className="r num">{x.counts.strong_no}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
          <span className="small">
            {(() => { const a = V.positivePercent(rounds[0]), b = V.positivePercent(rounds[rounds.length - 1]); return b === a ? `The share saying yes held at ${a}%.` : `The share saying yes went from ${a}% to ${b}% after discussion.`; })()}
          </span>
        </div>
      )}
    </section>
  );
}

/** 5. Objections and themes, ranked, with how many personas raised each. */
export function Objections({ r }: { r: BusinessResult }) {
  const list = (title: string, id: string, xs: BusinessResult["objections"]) => (
    <section className="panel" aria-labelledby={id}>
      <div className="panel-h"><h2 className="h2" id={id}>{title}</h2></div>
      {xs.length === 0 ? <div className="pad small muted">None came up in this run.</div> : (
        <ol style={{ margin: 0, padding: 0, listStyle: "none" }}>
          {xs.map((o) => { const n = V.raisedBy(o.frequency, r); return (
            <li key={o.rank} className="li"><span className="num">{o.rank}</span><span className="grow"><b>{o.label}</b><small>{o.detail}</small></span>
              <span className="stack s4" style={{ alignItems: "flex-end" }}><span className="small num">{n.count} of {n.of}</span><span className={`tag ${o.severity === "high" ? "alert" : ""}`}>{LEVEL[o.severity]}</span></span></li>
          ); })}
        </ol>
      )}
    </section>
  );
  return <div className="stack s20">{list("Objections", "obj-h", r.objections)}{list("Themes", "theme-h", r.themes)}</div>;
}

/** 5b. Biases to know about: how the simulated group leans, and where the research itself could be off. */
export function Biases({ i }: { i: Insights }) {
  return (
    <section className="panel" aria-labelledby="bias-h">
      <div className="panel-h"><h2 className="h2" id="bias-h">Biases to know about</h2></div>
      <div className="pad stack s8"><h3 className="h3" style={{ margin: 0 }}>How your focus group leans</h3></div>
      {i.leanings.length === 0 ? <div className="pad small muted" style={{ paddingTop: 0 }}>No clear buyer biases showed up in what these people said.</div> : (
        <ul style={{ margin: 0, padding: 0, listStyle: "none" }}>
          {i.leanings.map((l) => (
            <li key={l.kind} className="li"><span className="grow"><b>{l.label}</b><small>{l.means}</small><small className="muted">“{l.example.text}” ({l.example.personaId})</small></span>
              <span className="small num">{l.n} of {l.of}</span></li>
          ))}
        </ul>
      )}
      <div className="pad stack s8"><h3 className="h3" style={{ margin: 0 }}>Where this research could be off</h3></div>
      <ul style={{ margin: 0, padding: 0, listStyle: "none" }}>
        {i.limits.map((l) => <li key={l.kind} className="li"><span className="grow"><b>{l.text}</b><small>{l.didWhat}</small></span></li>)}
      </ul>
    </section>
  );
}

/** 5c. Up to three improvements to try, each with an estimate made before running. */
export function Improvements({ i }: { i: Insights }) {
  if (!i.improvements.length) return null;
  return (
    <section className="panel" aria-labelledby="imp-h">
      <div className="panel-h"><h2 className="h2" id="imp-h">Improvements to try</h2><span className="tag">Estimated before running</span></div>
      <ol style={{ margin: 0, padding: 0, listStyle: "none" }}>
        {i.improvements.map((x, k) => { const f = x.forecast; const moved = f.expected > f.now; return (
          <li key={x.rank} className="li" style={{ alignItems: "flex-start" }}><span className="num">{k + 1}</span>
            <span className="grow"><b>{x.change}</b>
              {x.proposal && <small>Try: {x.proposal}</small>}
              <small>{x.answers ? `Answers: ${x.answers}. ` : ""}{f.moves.length ? `Should move ${f.moves.length} ${f.moves.length === 1 ? "person" : "people"} (${f.moves.join(", ")}).` : "Nobody in this group raised what it answers."}</small>
            </span>
            <span className="stack s4" style={{ alignItems: "flex-end", textAlign: "right" }}>
              <span className="small">Positive now <b className="num">{f.now}%</b></span>
              {moved ? <><span className="small">About <b className="num">{f.expected}%</b> after</span><span className="small muted num">Likely {f.low}–{f.high}%</span></> : <span className="small muted">Unlikely to change this group</span>}
              <span className="small muted">{f.basis === "calibrated" ? "Adjusted from past reruns" : "Estimate"}</span>
            </span>
          </li>
        ); })}
      </ol>
      <div className="pad small muted" style={{ paddingTop: 0 }}>Each estimate counts who in this group the change answers and how firmly they said no. It’s a guide, not a promise.</div>
    </section>
  );
}

/** 6. Recommendations, ranked by expected impact. */
export function Recommendations({ r }: { r: BusinessResult }) {
  return (
    <section className="panel" aria-labelledby="rec-h">
      <div className="panel-h"><h2 className="h2" id="rec-h">Recommendations</h2><span className="tag">By expected impact</span></div>
      <ol style={{ margin: 0, padding: 0, listStyle: "none" }}>
        {V.byImpact(r).map((x, i) => (
          <li key={x.rank} className="li"><span className="num">{i + 1}</span><span className="grow"><b>{x.change}</b><small>{x.why}</small></span><span className={`tag ${x.expectedImpact === "high" ? "lime" : ""}`}>{LEVEL[x.expectedImpact]} impact</span></li>
        ))}
      </ol>
    </section>
  );
}

const KIND = { web: "Web", document: "Document", dataset: "Dataset", business_data: "Your data", simulation: "Simulation" } as const;
/** 7. Evidence: every source used, linked. */
export function Evidence({ r, print }: { r: BusinessResult; print?: boolean }) {
  return (
    <section className="panel" aria-labelledby="ev-h">
      <div className="panel-h"><h2 className="h2" id="ev-h">Evidence</h2><span className="small muted">{r.evidence.length} source{r.evidence.length === 1 ? "" : "s"}</span></div>
      <ul style={{ margin: 0, padding: 0, listStyle: "none" }}>
        {r.evidence.map((e) => (
          <li key={e.id} className="li"><span className="tag">{KIND[e.kind]}</span><span className="grow">
            {e.url ? <a href={e.url} target="_blank" rel="noopener noreferrer nofollow">{e.title}<span className="sr-only"> (opens in a new tab)</span></a> : <b>{e.title}</b>}
            {print && e.url && <small>{e.url}</small>}
          </span></li>
        ))}
      </ul>
    </section>
  );
}

/** 8. How this was done: the method statement, so the result is never a black box. */
export function Method({ r }: { r: BusinessResult }) {
  return (
    <section className="panel" aria-labelledby="method-h">
      <div className="panel-h"><h2 className="h2" id="method-h">How this was done</h2></div>
      <ul className="pad stack s8" style={{ margin: 0, listStyle: "none" }}>
        {V.methodStatement(r).map((line) => <li key={line} className="small">{line}</li>)}
      </ul>
    </section>
  );
}

const RUBRIC_LABELS: Record<string, string> = { hook: "Hook", relevance: "Relevance", clarity: "Clarity", offer: "Offer", trust: "Trust", differentiation: "Stands out", cta: "Call to action", execution: "Craft" };
const share = (n: number) => `${Math.round(n * 100)}%`;
const clock = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
const evidenceText = (e: string) => e.replace(/^said /, "Said at ").replace(/^measured:/, "Measured: ").replace(/_/g, " ");

/**
 * Ad test only, after the scoreboard: each ad's expert review (eight criteria, 0 to 5, weighted to 100, with the times
 * or parts it points to), kept apart from the simulated audience's scores, and for a video or sound ad the moments
 * people stopped watching or listening. Renders nothing when no ad has either.
 */
export function AdBreakdown({ r }: { r: BusinessResult }) {
  const ads = (r.adTest?.ads ?? []).filter((a) => a.critique || a.media);
  if (!ads.length) return null;
  return (
    <section className="panel" aria-labelledby="ads-h">
      <div className="panel-h"><h2 className="h2" id="ads-h">Ad by ad</h2><span className="tag">{ads.length} ad{ads.length === 1 ? "" : "s"}</span></div>
      <div className="pad stack s20">
        {ads.map((a) => (
          <article key={a.adId} className="stack s12" aria-labelledby={`ad-${a.adId}-h`}>
            <div className="row"><h3 className="h3" id={`ad-${a.adId}-h`} style={{ flex: 1 }}><b className="num">{a.rank}.</b> {a.name}</h3>
              <span className="tag">Audience {pct(a.overall)}</span>{a.critique && <span className="tag ink">Expert review {pct(a.critique.score)}</span>}</div>
            {a.media && <div className="stack s8">
              <div className="row" style={{ gap: 8 }}>
                <span className="tag">First 3 seconds held {share(a.media.hookHold)}</span>
                <span className="tag">{a.media.kind === "video" ? "Watched" : "Listened"} to the end {share(a.media.watchedThrough)}</span>
                {a.media.soundOff !== null && <span className="tag">Works with sound off {pct(a.media.soundOff)}</span>}
                {a.media.voiceMatch !== null && <span className="tag">Voice matches pictures {pct(a.media.voiceMatch)}</span>}
                <span className="tag">{a.media.brandAt !== null ? `Brand recognised at ${clock(a.media.brandAt)}` : "Brand not recognised"} · {share(a.media.brandShare)} of people</span>
              </div>
              {a.media.moments.length > 0 && <ol className="small" style={{ margin: 0, paddingLeft: 18 }} aria-label={`Where people stopped ${a.media.kind === "video" ? "watching" : "listening"}`}>
                {a.media.moments.map((m) => (
                  <li key={m.range}><b className="num">{m.range}</b> · {share(m.stopped)} stopped{m.reasons.length ? `: ${m.reasons.join("; ")}` : ""}
                    {(m.seen || m.said) && <span className="muted">{m.seen ? ` On screen: ${m.seen}.` : ""}{m.said ? ` Said: “${m.said}”` : ""}</span>}</li>))}
              </ol>}
              {a.media.coverage === "partial" && <span className="tiny muted">Part of the file couldn’t be checked, so some moments may be missing.</span>}
            </div>}
            {a.critique && <div className="stack s8">
              {a.critique.criteria.map((c) => (
                <div className="hbar" key={c.key}>
                  <span>{RUBRIC_LABELS[c.key] ?? c.key}</span>
                  <div className="bar" role="img" aria-label={`${RUBRIC_LABELS[c.key] ?? c.key}: ${c.score} of 5`}><span style={{ width: `${Math.max(2, c.score * 20)}%` }} /></div>
                  <span className="num">{c.score} of 5</span>
                  {(c.why || c.evidence.length > 0) && <span className="small muted" style={{ gridColumn: "1 / -1" }}>{c.why}{c.evidence.length > 0 && <> {c.evidence.map((e) => <span key={e} className="tag ghost">{evidenceText(e)}</span>)}</>}</span>}
                </div>))}
              {a.critique.topFixes.length > 0 && <div className="small"><b>Fix first</b><ul style={{ margin: 0, paddingLeft: 18 }}>{a.critique.topFixes.map((f) => <li key={f}>{f}</li>)}</ul></div>}
            </div>}
          </article>))}
        <span className="tiny muted">The expert review is an AI creative strategist’s score against eight criteria, not by the simulated audience. Times point to the moment in your file.</span>
      </div>
    </section>
  );
}
