/**
 * Page `/marketing/research`. Permission checked on the server: `research.workspace` (via researchPage, after marketing.workspace).
 */

import type { Metadata } from "next";
import Link from "next/link";
import * as Research from "@/products/prove/research";
import { RESEARCH_MODELS } from "@/products/prove/research/models";
import { researchPage } from "@/app/marketing/page-guard";
import { num, when } from "@/shared/format";
import { statusTag } from "../experiments/status";

export const metadata: Metadata = { title: "Research" };

/**
 * Research: pick a model. Design: the "Research department" block of flow-client-05-ideas (Ideas.dc.html) — the page head,
 * the four model cards (Ad, Idea, Reaction, Market) and the results table. Each card carries the model's one plain question.
 */
export default async function ResearchHome() {
  const actor = await researchPage();
  const lim = await Research.workspaceLimits(actor);
  const lib = await Research.library(actor, { limit: 8 });
  if (!lim.ok || !lib.ok) throw new Error("research read refused"); // the error boundary shows the error state
  const left = Math.max(0, lim.data.maxExperimentsMonth - lim.data.usedThisMonth);
  const recent = lib.data;
  return (
    <div className="stack s16">
      <div className="ti-h">
        <div><span className="eyebrow">Research department</span><h1>What would you like to know?</h1>
          <p>Each model tests your question on a simulated audience. Results come back here, and the winners move to sales.</p></div>
        <span className="row" style={{ gap: 6 }}><Link className="btn" href="/marketing/experiments">All experiments</Link></span>
      </div>
      <p className="small muted" style={{ margin: 0 }}>{num(left)} of {num(lim.data.maxExperimentsMonth)} experiments left on your plan this month.</p>
      <div className="models">
        {RESEARCH_MODELS.map((m) => (
          <Link key={m.key} className={m.cls} href={`/marketing/research/new?model=${m.key}`} aria-label={`${m.name} model: ${m.question} Start a test`}>
            <strong>{m.name}<br />Model</strong><span><b>{m.question}</b> {m.description}</span><em>Start a test →</em>
          </Link>
        ))}
      </div>
      {recent.length ? (
        <div className="panel"><div className="tbl-wrap" role="region" aria-label="Latest experiments" tabIndex={0}><table className="tbl"><thead><tr>
          <th>Experiment</th><th>Model</th><th>Result</th><th>Status</th><th><span className="sr-only">Actions</span></th>
        </tr></thead><tbody>
          {recent.map((e) => (
            <tr key={e.id}>
              <td><b>{e.briefPreview.slice(0, 70)}</b><small style={{ display: "block" }} className="muted">{when(e.createdAt)}</small></td>
              <td>{e.modelName}</td>
              <td className="small">{e.verdict ?? (e.status === "failed" ? "It couldn’t finish. Open it to try again." : "—")}</td>
              <td>{statusTag(e.status, e.statusLabel)}</td>
              <td style={{ textAlign: "right" }}>
                <Link className={e.status === "complete" ? "btn sm lime" : "btn sm"} href={e.status === "complete" ? `/marketing/experiments/${e.id}/results` : `/marketing/experiments/${e.id}`}>
                  {e.status === "complete" ? "See results →" : e.status === "draft" ? "Continue" : "Open"}</Link>
              </td>
            </tr>))}
        </tbody></table></div></div>
      ) : (
        <section className="panel empty"><h2 className="h2">No experiments yet</h2>
          <span className="small" style={{ maxWidth: 480 }}>Pick a model above to run your first test. It takes a few minutes, and the results show here.</span>
          <Link className="btn lime" href="/marketing/research/new?model=ad">Start an Ad test</Link></section>
      )}
    </div>
  );
}
