/**
 * Page `/marketing/experiments/compare`. Permission checked on the server: `research.workspace` (via researchPage, after marketing.workspace).
 */

import type { Metadata } from "next";
import Link from "next/link";
import * as Research from "@/products/prove/research";
import { researchPage } from "@/app/marketing/page-guard";
import type { ReactNode } from "react";
import { when } from "@/shared/format";

export const metadata: Metadata = { title: "Compare experiments" };

const CONF: Record<string, string> = { low: "Low", medium: "Medium", high: "High" };

/** Two or three finished experiments side by side: the same fields for each, so the difference is easy to see. */
export default async function Compare({ searchParams }: PageProps<"/marketing/experiments/compare">) {
  const actor = await researchPage();
  const sp = await searchParams;
  const ids = (typeof sp.ids === "string" ? sp.ids : "").split(",").filter(Boolean).slice(0, 4);
  const r = await Research.compare(actor, ids);
  const head = (
    <div className="ti-h"><div><span className="eyebrow">Experiments</span><h1>Compare</h1><p>Finished experiments side by side.</p></div>
      <Link className="btn" href="/marketing/experiments">Back to experiments</Link></div>
  );
  if (!r.ok) return (<div className="stack s16">{head}<section className="panel empty"><h2 className="h2">These can’t be compared</h2>
    <span className="small">{r.error}</span><Link className="btn lime" href="/marketing/experiments">Pick experiments</Link></section></div>);
  const rows: [string, (x: Research.CompareRow) => ReactNode][] = [
    ["Model", (x) => x.modelName], ["Finished", (x) => (x.finishedAt ? when(x.finishedAt) : "—")], ["Verdict", (x) => x.verdict],
    ["Confidence", (x) => CONF[x.confidence]], ["Top option", (x) => (x.topOption ? `${x.topOption.label} (${Math.round(x.topOption.score)})` : "—")],
    ["Top objection", (x) => x.topObjection ?? "—"], ["Best segment", (x) => x.bestSegment ?? "—"], ["Top recommendation", (x) => x.topRecommendation ?? "—"], ["Personas", (x) => x.personas],
  ];
  return (
    <div className="stack s16">
      {head}
      <div className="panel"><div className="tbl-wrap" role="region" aria-label="Comparison" tabIndex={0}><table className="tbl"><thead><tr>
        <th scope="col"><span className="sr-only">Field</span></th>
        {r.data.map((x) => <th scope="col" key={x.id} style={{ minWidth: 220 }}>{x.briefPreview.slice(0, 60)}</th>)}
      </tr></thead><tbody>
        {rows.map(([label, cell]) => <tr key={label}><th scope="row" className="nm">{label}</th>{r.data.map((x) => <td key={x.id} className="small">{cell(x)}</td>)}</tr>)}
        <tr><th scope="row"><span className="sr-only">Open</span></th>{r.data.map((x) => <td key={x.id}><Link className="btn sm" href={`/marketing/experiments/${x.id}/results`}>See results →</Link></td>)}</tr>
      </tbody></table></div></div>
      <p className="small muted">Results come from simulated audiences. Use them to decide what to test with real customers.</p>
    </div>
  );
}
