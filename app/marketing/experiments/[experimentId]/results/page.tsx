/**
 * Page `/marketing/experiments/[experimentId]/results`. Permission checked on the server: `research.results.view` (via experimentPage); the track record also needs `marketing.insight`.
 */

import type { Metadata } from "next";
import Link from "next/link";
import { can } from "@/platform/identity/permissions";
import { resultsPage } from "@/products/prove/research/results-page";
import { hasBuyerProfile } from "@/products/prove/research";
import { listChats, GROUP_SIZE } from "@/products/prove/research/chat";
import * as Learning from "@/products/prove/learning";
import { STOP_LABELS } from "@/products/prove/research/outcome-target";
import { isActive } from "@/products/prove/research/types";
import * as V from "@/products/prove/research/results-view";
import { SimulationFooter, SimulationNotice } from "@/components/research/Disclaimer";
import { NoResearchAccess } from "@/components/research/NoResearchAccess";
import { AutoRefresh } from "@/components/research/AutoRefresh";
import { experimentPage } from "../guard";
import { AdBreakdown, Biases, Evidence, Improvements, Objections, OpinionShift, Method, Reactions, Recommendations, Scoreboard, Verdict } from "./Sections";
import { NextSteps } from "./NextSteps";
import { PersonaChat } from "./PersonaChat";
import { PersonaDrawer } from "./PersonaDrawer";
import { Reruns } from "./Reruns";
import { rerunPanel } from "@/products/prove/research/reruns";

export const metadata: Metadata = { title: "Research results" };

type Props = { params: Promise<{ experimentId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };
const title = (brief: string) => { const t = brief.split(/\n/)[0].trim(); return t.length > 90 ? t.slice(0, 89).trimEnd() + "…" : t; };

/**
 * Design: Research results (canvas "Results", flow-client-06-results), extended with the sections the marketing team
 * asked for. Same layout for all four research models. Engine names never appear: the data comes from the business view.
 */
export default async function ResultsPage({ params, searchParams }: Props) {
  const { experimentId } = await params;
  const actor = await experimentPage();
  if (!actor) return <NoResearchAccess />;
  const page = await resultsPage(actor, experimentId);
  if (!page.ok) {
    return (
      <section className="panel empty" style={{ margin: "40px auto", maxWidth: 560 }}>
        <h1 className="h1">We can’t find that experiment</h1>
        <span className="small">{page.error} It may belong to another business, or the link may be wrong.</span>
        <Link className="btn lime" href="/marketing/experiments">Open your experiments</Link>
      </section>
    );
  }
  const { experiment: e, result: r, goals } = page.data;
  const base = `/marketing/experiments/${e.id}/results`;
  const header = (
    <div className="ph">
      <div className="ph-l">
        <span className="eyebrow">Research · {e.modelName}</span>
        <h1 className="display d-m">{title(e.brief)}</h1>
        <p className="lede">{r ? "Finished test" : e.statusLabel}{e.finishedAt ? ` · ${e.finishedAt.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}` : ""}</p>
      </div>
      <div className="ph-r"><Link className="btn ghost" href="/marketing/experiments">All experiments</Link></div>
    </div>
  );

  // Not finished yet: show where it stands, with no results to misread.
  if (!r) {
    const running = isActive(e.status), notRun = ["draft", "preparing", "awaiting_approval"].includes(e.status);
    return (
      <div className="stack s28">
        {header}
        {running && (
          <section className="panel pad stack" aria-labelledby="run-h">
            <AutoRefresh label={`${e.statusLabel}, ${e.percent}% done`} />
            <h2 className="h2" id="run-h">The research is still running</h2>
            <div className="hbar"><span>{e.statusLabel}</span><div className="bar" role="progressbar" aria-valuenow={e.percent} aria-valuemin={0} aria-valuemax={100} aria-label="Progress"><span style={{ width: `${e.percent}%` }} /></div><span className="num">{e.percent}%</span></div>
            <span className="small muted">This page updates by itself. Results appear here when the run finishes.</span>
          </section>
        )}
        {notRun && (
          <section className="panel empty"><h2 className="h2">This experiment hasn’t been run yet</h2><span className="small">{e.status === "awaiting_approval" ? "Its focus group is ready to review. Once it’s approved you can run it." : e.status === "preparing" ? "Its focus group is being built." : "Run it to see what the simulated buyers think."}</span><Link className="btn lime" href={`/marketing/experiments/${e.id}`}>Open the experiment</Link></section>
        )}
        {(e.status === "failed" || e.status === "cancelled") && (
          <section className="panel empty" role="alert"><h2 className="h2">{e.status === "failed" ? "This experiment didn’t finish" : "This experiment was stopped"}</h2>
            <span className="small">{e.error ?? "There are no results to show."} You aren’t charged for a run that didn’t finish. Your brief is kept, so you can try again.</span>
            <Link className="btn lime" href={`/marketing/experiments/${e.id}`}>Try again</Link></section>
        )}
        <SimulationFooter />
      </div>
    );
  }

  const sp = await searchParams;
  const filters = V.parseFilters(r, sp);
  const personaId = typeof sp.persona === "string" ? sp.persona : undefined;
  const persona = personaId ? r.personaReactions.find((p) => p.personaId === personaId) : undefined;
  const t = { tenantId: actor.tenantId };

  const [buyerRes, chatRes, trackRes, rerunRes] = await Promise.all([
    page.data.can.sendToSales ? hasBuyerProfile(actor, e.id) : Promise.resolve(null),
    listChats(actor, e.id),
    can(actor, "marketing.insight", t) ? Learning.trackRecord(actor) : Promise.resolve(null),
    rerunPanel(actor, e.id),
  ]);
  const buyer = buyerRes?.ok ? buyerRes.data : { sendable: false, sent: false };
  const buyerReason = buyer.sent ? "Already sent. Sales has a draft buyer list to review." : buyer.sendable ? null : "This run found no buyer profile to send.";
  const track = trackRes?.ok ? trackRes.data.find((x) => x.modelType === e.modelType)?.summary ?? null : null;
  const chats = chatRes.ok ? chatRes.data : [];
  const active = goals.find((g) => g.status === "active");
  const goalHref = `/marketing/experiments/${e.id}/outcome${active ? "" : "?new=1"}`;
  const winner = V.scoreboard(r)[0]?.kind === "option" ? V.scoreboard(r)[0].label : null;

  return (
    <div className="stack s28">
      {header}
      <SimulationNotice />
      <Verdict r={r} trackRecord={track} />
      <Scoreboard r={r} />
      <AdBreakdown r={r} />
      <Reactions r={r} filters={filters} base={base} interactive />
      <OpinionShift r={r} />
      <Objections r={r} />
      {page.data.insights && <Biases i={page.data.insights} />}
      {page.data.insights && <Improvements i={page.data.insights} />}
      {rerunRes.ok && <Reruns experimentId={e.id} panel={rerunRes.data} />}
      <Recommendations r={r} />
      <Evidence r={r} />
      <Method r={r} />
      {goals.length > 0 && (
        <section className="panel" aria-labelledby="goals-h">
          <div className="panel-h"><h2 className="h2" id="goals-h">Desired outcomes</h2></div>
          <ul style={{ margin: 0, padding: 0, listStyle: "none" }}>
            {goals.map((g) => <li key={g.goalId} className="li"><span className="grow"><b>{g.targetText}</b></span><span className={`tag ${g.status === "reached" ? "ok" : ""}`}>{g.status === "active" ? "In progress" : STOP_LABELS[g.status]}</span><Link className="btn ghost sm" href={`/marketing/experiments/${e.id}/outcome?goal=${g.goalId}`}>Open</Link></li>)}
          </ul>
        </section>
      )}
      <NextSteps experimentId={e.id} base={base} can={page.data.can} buyer={{ ...buyer, reason: buyerReason }} adModel={(e.modelType as string) === "ad_test"} winner={winner} goalHref={goalHref} />
      <PersonaChat experimentId={e.id} personas={r.personaReactions.map((p) => ({ id: p.personaId, label: `${p.personaId}: ${p.summary.slice(0, 60)}` }))}
        chats={chats.map((c) => ({ id: c.id, to: c.to, question: c.question, status: c.status, answers: c.answers }))} canAsk={page.data.can.chat} groupSize={GROUP_SIZE} />
      {chats.some((c) => c.status === "pending") && <AutoRefresh label="Waiting for persona answers" />}
      <SimulationFooter />
      {persona && (
        <PersonaDrawer closeHref={V.filterHref(base, filters, {})} p={{
          personaId: persona.personaId, summary: persona.summary, segment: persona.segment, firstReaction: persona.firstReaction, finalPosition: persona.finalPosition,
          stanceLabel: V.STANCE_LABELS[persona.finalStance], initialLabel: persona.initialStance ? V.STANCE_LABELS[persona.initialStance] : undefined, quote: persona.quote,
          objections: persona.objections, reasoning: persona.reasoning, interview: persona.interview,
        }} />
      )}
    </div>
  );
}
