/**
 * Page `/marketing/experiments/[experimentId]/results/print`: the printable results. Permission checked on the server: `research.results.view` (via experimentPage).
 */

import type { Metadata } from "next";
import { resultsPage } from "@/products/prove/research/results-page";
import { SimulationFooter, SimulationNotice } from "@/components/research/Disclaimer";
import { disclaimerText } from "@/products/prove/disclaimer/text";
import { NoResearchAccess } from "@/components/research/NoResearchAccess";
import { experimentPage } from "../../guard";
import { AdBreakdown, Biases, Evidence, Improvements, Objections, OpinionShift, Method, Reactions, Recommendations, Scoreboard, Verdict } from "../Sections";
import { PrintButton } from "../PrintButton";
import { recordExport } from "@/products/prove/research/exports";
import { requestMeta } from "@/shared/security/request-context";

export const metadata: Metadata = { title: "Research results (print)" };

/**
 * Export PDF: the results as a print view (the browser's "Save as PDF" makes the file, so nothing heavy runs on the
 * Worker). The AI simulation disclaimer is at the top and bottom of every page printed. No buttons, filters or chat.
 */
export default async function PrintResults({ params }: { params: Promise<{ experimentId: string }> }) {
  const { experimentId } = await params;
  const actor = await experimentPage();
  if (!actor) return <NoResearchAccess />;
  const page = await resultsPage(actor, experimentId);
  if (!page.ok || !page.data.result) {
    return <section className="panel empty"><h1 className="h1">There’s nothing to export yet</h1><span className="small">Results can be exported once the run has finished.</span></section>;
  }
  await recordExport(actor, await requestMeta(), experimentId, "print");
  const { experiment: e, result: r } = page.data;
  return (
    // Full width with no minimum: this sits in the frame's flex row, where the wide table would push the page past a phone.
    <div className="stack s20" style={{ width: "100%", minWidth: 0, maxWidth: 960, margin: "0 auto", padding: "24px 16px" }}>
      {/* Browsers leave backgrounds out of a PDF unless told otherwise, which lost the verdict's dark panel and the score bars. */}
      <style>{"@media print{.no-print,.side,.top,.skip{display:none!important}.app{display:block!important}body,.app,.main{background:#fff!important}.panel{break-inside:avoid}*{-webkit-print-color-adjust:exact;print-color-adjust:exact}}"}</style>
      <div className="row between no-print"><span className="small muted">Print view. Choose “Save as PDF” in the print dialog.</span><PrintButton /></div>
      <header className="stack s8">
        <span className="eyebrow">Research · {e.modelName}</span>
        <h1 className="h1">{e.brief.split(/\n/)[0].slice(0, 160)}</h1>
        <span className="small muted" data-disclaimer-text>{disclaimerText("short")}</span>
      </header>
      <SimulationNotice />
      <Verdict r={r} />
      <Scoreboard r={r} />
      <AdBreakdown r={r} />
      <Reactions r={r} filters={{}} base="" interactive={false} />
      <OpinionShift r={r} />
      <Objections r={r} />
      {page.data.insights && <Biases i={page.data.insights} />}
      {page.data.insights && <Improvements i={page.data.insights} />}
      <Recommendations r={r} />
      <Evidence r={r} print />
      <Method r={r} />
      <SimulationFooter />
    </div>
  );
}
