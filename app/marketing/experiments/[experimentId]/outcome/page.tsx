/**
 * Page `/marketing/experiments/[experimentId]/outcome`. Permission checked on the server: `research.results.view` (via experimentPage), then the experiment must belong to this business.
 */

import type { Metadata } from "next";
import Link from "next/link";
import { resultsPage } from "@/products/prove/research/results-page";
import { getOutcome } from "@/products/prove/research/outcomes";
import * as V from "@/products/prove/research/results-view";
import { OutcomeCaveat, SimulationFooter } from "@/components/research/Disclaimer";
import { NoResearchAccess } from "@/components/research/NoResearchAccess";
import { AutoRefresh } from "@/components/research/AutoRefresh";
import { experimentPage } from "../guard";
import { TargetForm } from "./TargetForm";
import { RoundApproval } from "./RoundApproval";

export const metadata: Metadata = { title: "Desired outcome" };
type Props = { params: Promise<{ experimentId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

/** The brief's first line, short enough for the page head. */
const lede = (brief: string) => { const t = brief.split(/\n/)[0].trim(); return t.length > 120 ? t.slice(0, 119).trimEnd() + "…" : t; };

/**
 * Desired-outcome mode: the team states a target, the platform proposes changes, each round runs one experiment per
 * change after a marketing lead's yes, and a table shows every version against the target until it is reached, stops
 * improving, or hits the plan's round limit.
 */
export default async function OutcomePage({ params, searchParams }: Props) {
  const { experimentId } = await params;
  const sp = await searchParams;
  const actor = await experimentPage();
  if (!actor) return <NoResearchAccess />;
  const page = await resultsPage(actor, experimentId);
  if (!page.ok) {
    return <section className="panel empty" style={{ margin: "40px auto", maxWidth: 560 }}><h1 className="h1">We can’t find that experiment</h1><span className="small">{page.error}</span><Link className="btn lime" href="/marketing/experiments">Open your experiments</Link></section>;
  }
  const { experiment: e, result: r, goals, can } = page.data;
  const back = `/marketing/experiments/${e.id}/results`;
  const header = (sub: string) => (
    <div className="ph">
      <div className="ph-l"><span className="eyebrow">Desired outcome · {e.modelName}</span><h1 className="display d-m">{sub}</h1><p className="lede">{lede(e.brief)}</p></div>
      <div className="ph-r"><Link className="btn ghost" href={back}>Back to results</Link></div>
    </div>
  );
  if (!r) {
    return <div className="stack s28">{header("Set a desired outcome")}<section className="panel empty"><h2 className="h2">The run hasn’t finished yet</h2><span className="small">You can set a target once there are results to start from.</span><Link className="btn lime" href={back}>Open results</Link></section><SimulationFooter /></div>;
  }

  const goalId = typeof sp.goal === "string" ? sp.goal : sp.new ? undefined : goals.find((g) => g.status === "active")?.goalId ?? goals[0]?.goalId;
  if (!goalId) {
    return (
      <div className="stack s28">
        {header("Set a desired outcome")}
        <OutcomeCaveat />
        {can.outcome
          ? <TargetForm experimentId={e.id} segments={V.facets(r).segments} options={r.scores.filter((s) => s.kind === "option").map((s) => s.label)} />
          : <section className="panel empty"><h2 className="h2">No target set yet</h2><span className="small">Your marketing lead or members set targets. You’ll see every round here once one is set.</span></section>}
        <SimulationFooter />
      </div>
    );
  }

  const res = await getOutcome(actor, goalId);
  if (!res.ok) {
    return <div className="stack s28">{header("Desired outcome")}<section className="panel empty" role="alert"><h2 className="h2">We can’t find that target</h2><span className="small">{res.error}</span><Link className="btn lime" href={`/marketing/experiments/${e.id}/outcome?new=1`}>Set a target</Link></section></div>;
  }
  const g = res.data;
  const running = g.rounds.some((x) => x.status === "running");
  const rows = g.rounds.filter((x) => x.status !== "proposed" && x.status !== "cancelled").flatMap((x) => x.variants.filter((v) => v.included).map((v) => ({ ...v, roundStatus: x.status })));

  return (
    <div className="stack s28">
      {header(g.targetText)}
      <div className="row"><span className={`tag ${g.status === "reached" ? "ok" : g.status === "active" ? "lime" : ""}`}>{g.statusLabel}</span><span className="small muted">Round {g.roundsDone} of up to {g.maxRounds}</span></div>
      <OutcomeCaveat />
      {running && <section className="notice" role="status"><AutoRefresh label="A round is running" /><span>Round {g.rounds.find((x) => x.status === "running")?.round} is running. This page updates by itself.</span></section>}

      <section className="panel" aria-labelledby="tbl-h">
        <div className="panel-h"><h2 className="h2" id="tbl-h">Each version against the target</h2></div>
        <div className="tbl-wrap" style={{ border: 0 }} role="region" aria-label="Versions against the target" tabIndex={0}>
          <table className="tbl">
            <thead><tr><th>Round</th><th>Change tried</th><th>Result</th><th>Against target</th><th className="r">Versus the version before</th></tr></thead>
            <tbody>
              {rows.map((v) => (
                <tr key={v.id}>
                  <td className="num">{v.round}</td>
                  <td><span className="tag">{v.leverLabel}</span> {v.change}{v.best && <span className="tag lime" style={{ marginLeft: 6 }}>Best so far</span>}</td>
                  <td className="small">{v.display ?? (v.roundStatus === "running" ? "Running…" : "Not measured")}</td>
                  <td>{v.met === null ? <span className="small muted">–</span> : v.met ? <span className="tag ok">Meets target</span> : <span className="tag">Below target</span>}</td>
                  <td className="r num">{v.delta === null ? "–" : `${v.delta > 0 ? "+" : ""}${v.delta}`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {g.pending && (
        <RoundApproval experimentId={e.id} goalId={g.goalId} round={g.pending.round} estimate={g.pending.estimateCredits} canApprove={g.canApprove} canRun={g.canRun}
          variants={g.pending.variants.map((v) => ({ id: v.id, leverLabel: v.leverLabel, change: v.change, proposal: v.proposal }))} />
      )}

      {g.status !== "active" && (
        <section className="panel" aria-labelledby="sum-h">
          <div className="panel-h"><h2 className="h2" id="sum-h">What worked and what didn’t</h2></div>
          <div className="pad stack">
            {g.finishedNote && <p className="small" style={{ margin: 0 }}><b>{g.statusLabel}.</b> {g.finishedNote}</p>}
            {g.best && <p className="small" style={{ margin: 0 }}>Best version: <b>{g.best.change}</b> ({g.best.display ?? "not measured"}).</p>}
            {g.summary ? (
              <div className="stack s8">
                {g.summary.worked.length > 0 && <div><b className="small">Worked</b><ul className="small" style={{ margin: "4px 0 0", paddingLeft: 18 }}>{g.summary.worked.map((w) => <li key={w.change}>{w.change} (+{w.delta})</li>)}</ul></div>}
                {g.summary.didnt.length > 0 && <div><b className="small">Didn’t help</b><ul className="small" style={{ margin: "4px 0 0", paddingLeft: 18 }}>{g.summary.didnt.map((w) => <li key={w.change}>{w.change} ({w.delta})</li>)}</ul></div>}
              </div>
            ) : <span className="small muted">No changes were run, so there’s nothing to compare yet.</span>}
            {can.outcome && <div><Link className="btn lime" href={`/marketing/experiments/${e.id}/outcome?new=1`}>Set a new target</Link></div>}
          </div>
        </section>
      )}
      <SimulationFooter />
    </div>
  );
}
