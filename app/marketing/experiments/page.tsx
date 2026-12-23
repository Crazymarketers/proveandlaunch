/**
 * Page `/marketing/experiments`. Permission checked on the server: `research.workspace` (via researchPage, after marketing.workspace).
 */

import type { Metadata } from "next";
import Link from "next/link";
import * as Research from "@/products/prove/research";
import { RESEARCH_MODELS } from "@/products/prove/research/models";
import { researchPage } from "@/app/marketing/page-guard";
import { Library } from "./Library";

export const metadata: Metadata = { title: "Experiments" };

/** Experiments on one page of the library. */
const PAGE = 50;
/** "Running" covers every stage of a run, including waiting in line: people look for "is it going?", not for a stage. */
const STATUS_FILTERS: [string, string][] = [["", "Any status"], ["complete", "Complete"], ["running", "Running"], ["awaiting_approval", "Waiting for approval"], ["preparing", "Building focus group"], ["draft", "Not started"], ["failed", "Failed"], ["cancelled", "Cancelled"]];

/** The experiment library: search, filter by model and status, compare two or three side by side. */
export default async function Experiments({ searchParams }: PageProps<"/marketing/experiments">) {
  const actor = await researchPage();
  const sp = await searchParams;
  const str = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string).slice(0, 100) : "");
  const filter = { search: str("q"), model: str("model"), status: str("status") };
  const page = Math.min(Math.max(1, Number.parseInt(str("page"), 10) || 1), 1000);
  // One more than a page, only to know whether there is an older one to go to.
  const lib = await Research.library(actor, { ...filter, limit: PAGE + 1, offset: (page - 1) * PAGE });
  if (!lib.ok) throw new Error("research read refused"); // the error boundary shows the error state
  const filtered = !!(filter.search || filter.model || filter.status);
  const rows = lib.data.slice(0, PAGE), older = lib.data.length > PAGE;
  const pageHref = (n: number) => "/marketing/experiments?" + new URLSearchParams(Object.entries({ q: filter.search, model: filter.model, status: filter.status, page: n > 1 ? String(n) : "" }).filter(([, v]) => v));
  return (
    <div className="stack s16">
      <div className="ti-h">
        <div><span className="eyebrow">Research department</span><h1>Experiments</h1><p>Every test your team has run. Pick two or three finished ones to compare them side by side.</p></div>
        <Link className="btn lime" href="/marketing/research">New experiment</Link>
      </div>
      <form className="row" role="search" aria-label="Find experiments" style={{ gap: 8, flexWrap: "wrap" }}>
        <input className="input" style={{ width: 280, maxWidth: "100%" }} type="search" name="q" defaultValue={filter.search} placeholder="Search briefs…" aria-label="Search briefs" autoComplete="off" />
        <select className="select" name="model" defaultValue={filter.model} aria-label="Model" style={{ width: 160 }}>
          <option value="">Any model</option>{RESEARCH_MODELS.map((m) => <option key={m.key} value={m.key}>{m.name}</option>)}</select>
        <select className="select" name="status" defaultValue={filter.status} aria-label="Status" style={{ width: 160 }}>
          {STATUS_FILTERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        <button type="submit" className="btn">Search</button>
        {filtered && <Link className="btn ghost" href="/marketing/experiments">Clear all filters</Link>}
      </form>
      {rows.length ? <>
        <Library key={page} rows={rows} />
        {(page > 1 || older) && <nav className="row" aria-label="More experiments">
          {page > 1 && <Link className="btn ghost sm" href={pageHref(page - 1)} rel="prev">Show newer</Link>}
          <span className="sp" /><span className="small muted">Page {page}</span>
          {older && <Link className="btn ghost sm" href={pageHref(page + 1)} rel="next">Show older</Link>}</nav>}
      </> : filtered || page > 1 ? (
        <section className="panel empty"><h2 className="h2">No experiment matches</h2><span className="small">Try fewer words or another model or status.</span>
          <Link className="btn ghost sm" href="/marketing/experiments">Clear all filters</Link></section>
      ) : (
        <section className="panel empty"><h2 className="h2">No experiments yet</h2><span className="small" style={{ maxWidth: 460 }}>Run a first test: pick the question you want answered and the audience to ask.</span>
          <Link className="btn lime" href="/marketing/research">Start an experiment</Link></section>
      )}
    </div>
  );
}
