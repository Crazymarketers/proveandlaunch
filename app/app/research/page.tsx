/**
 * Page `/app/research`. Permission checked on the server: `research.owner_summary` (via ownerPage: a signed-in business member, then this permission; others see the "Only the owner" state).
 */

import type { Metadata } from "next";
import Link from "next/link";
import { OwnerOnly } from "@/components/business/OwnerOnly";
import * as Research from "@/products/prove/research";
import * as Learning from "@/products/prove/learning";
import { RESEARCH_MODELS } from "@/products/prove/research/models";
import { money, num, when } from "@/shared/format";
import { ownerPage } from "../owner";
import { MediaStorage } from "./MediaStorage";

export const metadata: Metadata = { title: "Research" };

const usd = (c: number) => money(c / 100);

/**
 * Owner: the research overview. How much research ran, what it cost, and which experiments turned into revenue.
 * Design: the owner's view of the "Research department" (flow-client-05-ideas) — the model cards and the results table —
 * with the business shell's page head and KPI row, plus the research files kept and when each is deleted. The research
 * itself happens in the marketing workspace.
 */
export default async function ResearchOverview() {
  const actor = await ownerPage("research.owner_summary");
  if (!actor) return <OwnerOnly />;
  const o = await Research.ownerOverview(actor);
  const s = await Learning.ownerSummary(actor);
  const funnel = await Learning.experimentFunnel(actor);
  const files = await Research.listMediaAssets(actor);
  if (!o.ok || !s.ok) throw new Error("research read refused"); // the error boundary shows the error state
  const earned = (funnel.ok ? funnel.data : []).filter((f) => f.revenueCents > 0 || f.dealsWon > 0).sort((a, b) => b.revenueCents - a.revenueCents);
  // Asked for by id: the newest experiments may not include the older ones that went on to earn.
  const lib = await Research.library(actor, { ids: earned.map((f) => f.experimentId) });
  const names = new Map((lib.ok ? lib.data : []).map((e) => [e.id, e]));
  const v = o.data, l = s.data;

  const head = (
    <div className="ti-h">
      <div><span className="eyebrow">Research department</span><h1>Test it, sell it, learn from it</h1>
        <p>Your marketing team tests ideas on a simulated audience, sends the winners to sales, and learns from what really happens.</p></div>
      <span className="row" style={{ gap: 6 }}><Link className="btn" href="/app/team">Assign marketing roles and budget</Link><Link className="btn lime" href="/marketing/research">Open the research workspace</Link></span>
    </div>
  );

  if (!v.experimentsAllTime && !v.recent.length) return (
    <div className="stack s16">
      {head}
      <section className="panel empty">
        <h2 className="h2">No experiments yet</h2>
        <span className="small" style={{ maxWidth: 520 }}>Give someone the Marketing lead role, set a monthly research budget, then run a first test. Results, the buyers they point to and the revenue they bring show here.</span>
        <Link className="btn lime" href="/marketing/research">Run your first experiment</Link>
      </section>
      <div className="models">
        {RESEARCH_MODELS.map((m) => <Link key={m.key} className={m.cls} href={`/marketing/research/new?model=${m.key}`}><strong>{m.name}<br />Model</strong><span>{m.question} {m.description}</span><em>Start a test →</em></Link>)}
      </div>
      {files.ok && files.data.length > 0 && <MediaStorage files={files.data} quotaBytes={Research.BUSINESS_MEDIA_QUOTA} />}
    </div>
  );

  return (
    <div className="stack s16">
      {head}
      <div className="kpis k4">
        <div className="kpi"><span className="eyebrow">Experiments run</span><b className="num">{num(v.experimentsThisMonth)}</b><span className="delta">this month · {num(v.experimentsAllTime)} in all{v.running ? ` · ${v.running} running` : ""}</span></div>
        <div className="kpi"><span className="eyebrow">Research credits</span><b className="num">{num(v.creditsThisMonth)}</b><span className="delta">used this month</span></div>
        <div className="kpi"><span className="eyebrow">Revenue influenced</span><b className="num">{usd(l.revenueInfluencedCents)}</b><span className="delta">won on leads research found</span></div>
        <div className="kpi"><span className="eyebrow">Return</span><b className="num">{l.returnMultiple == null ? "—" : `${l.returnMultiple}×`}</b><span className="delta">{l.creditsSpent ? `on ${num(l.creditsSpent)} credits (${usd(l.creditsSpentCents)})` : "once credits are spent"}</span></div>
      </div>
      {l.adSpendCents > 0 && (
        <p className="small muted" style={{ margin: 0 }}>
          Your team reported {usd(l.adSpendCents)} of ad spend and {num(l.adConversions)} conversions from ads your research picked.
          {l.totalReturnMultiple != null && <> Counting research and ads together, the return is <b>{l.totalReturnMultiple}×</b>.</>} <Link href="/marketing/ads">See ads</Link>
        </p>
      )}

      <section className="panel" aria-labelledby="rev-h">
        <div className="panel-h"><h2 className="h2" id="rev-h">Outcomes that turned into revenue</h2></div>
        {earned.length ? (
          <div className="tbl-wrap" role="region" aria-label="Experiments that turned into revenue" tabIndex={0}><table className="tbl"><thead><tr>
            <th>Experiment</th><th>Model</th><th className="r">Leads</th><th className="r">Meetings</th><th className="r">Deals won</th><th className="r">Revenue</th>
          </tr></thead><tbody>
            {earned.map((f) => { const e = names.get(f.experimentId); return (
              <tr key={f.experimentId}><td className="nm">{e?.briefPreview.slice(0, 80) ?? "Experiment"}<small>{e?.finishedAt ? `Finished ${when(e.finishedAt)}` : ""}</small></td>
                <td>{e?.modelName ?? "—"}</td><td className="r num">{num(f.leads)}</td><td className="r num">{num(f.meetings)}</td><td className="r num">{num(f.dealsWon)}</td><td className="r num">{usd(f.revenueCents)}</td></tr>); })}
          </tbody></table></div>
        ) : (
          <div className="panel empty"><h2 className="h2">No revenue from research yet</h2>
            <span className="small" style={{ maxWidth: 480 }}>When marketing sends an experiment’s buyers to sales and a deal is won on one of those leads, it shows here.</span></div>
        )}
      </section>

      <section className="panel" aria-labelledby="mdl-h">
        <div className="panel-h"><h2 className="h2" id="mdl-h">Experiments by model</h2></div>
        <div className="list">
          {v.byModel.map((m) => <div className="li" key={m.name}><b>{m.name}</b><span className="grow small muted">{m.question}</span><span className="num">{num(m.count)}</span></div>)}
        </div>
      </section>

      {files.ok && <MediaStorage files={files.data} quotaBytes={Research.BUSINESS_MEDIA_QUOTA} />}

      <section className="panel" aria-labelledby="rec-h">
        <div className="panel-h row between"><h2 className="h2" id="rec-h">Latest experiments</h2><Link className="btn ghost sm" href="/marketing/experiments">All experiments</Link></div>
        <div className="list">
          {v.recent.map((e) => <div className="li" key={e.id}><span className="grow"><b>{e.briefPreview.slice(0, 90)}</b><small>{e.modelName} · {when(e.createdAt)}</small></span><span className="tag">{e.statusLabel}</span></div>)}
        </div>
      </section>
    </div>
  );
}
