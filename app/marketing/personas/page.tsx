/**
 * Page `/marketing/personas`. Permission checked on the server: `research.workspace` (via researchPage, after marketing.workspace).
 */

import type { Metadata } from "next";
import Link from "next/link";
import * as Research from "@/products/prove/research";
import { num, when } from "@/shared/format";
import { EmptyState } from "@/components/ui/States";
import { data, researchPage } from "../page-guard";

export const metadata: Metadata = { title: "Personas" };

/**
 * The profile rows to show (finding IND-014): only fields that have a value, each marked "Assumed" when it was a
 * reasonable guess rather than taken from the business or from data, so nobody reads a guess as a finding.
 */
function profileRows(p: Research.Persona) {
  const f = p.profile;
  const value = { buyingRole: f.buyingRole ? Research.BUYING_ROLE_LABEL[f.buyingRole] : "", trigger: f.trigger, criteria: f.criteria.join(" · "), currentSolution: f.currentSolution, channels: f.channels.join(" · ") };
  return Research.PERSONA_PROFILE_FIELDS.filter((k) => value[k]).map((k) => ({ key: k, label: Research.PROFILE_LABEL[k], value: value[k], assumed: f.assumed.includes(k) }));
}

const ORIGIN = { built: "Built from evidence", edited: "Edited by your team", added: "Added by your team" } as const;

/**
 * Personas: the business's persona library, the simulated buyers every experiment reuses. The menu already linked here but
 * the page was missing (gap review 2026-12-06). Grouped by segment, with the evidence behind each persona and whether real
 * results have updated it. Read-only: personas are edited inside an experiment's focus group, where the change is
 * approved before a run uses it. Not on the design canvas; built from the existing marketing pieces.
 */
export default async function Personas({ searchParams }: { searchParams: Promise<{ segment?: string }> }) {
  const actor = await researchPage();
  const all = data(await Research.listPersonas(actor));
  const { segment } = await searchParams;
  const segments = [...new Set(all.map((p) => p.segment))].sort();
  const shown = segment && segments.includes(segment) ? all.filter((p) => p.segment === segment) : all;
  const groups = segments.filter((s) => shown.some((p) => p.segment === s));
  const learned = all.filter((p) => p.groundingVersion > 0).length;

  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">Research department</span><h1 className="display d-m">Personas</h1>
        <p className="lede">The simulated buyers your experiments use, built from evidence and updated from real sales and ad results.</p></div>
        <div className="ph-r"><Link className="btn lime" href="/marketing/research">Run a test</Link></div></div>

      {!all.length ? (
        <EmptyState eyebrow="Personas" title="No personas yet" line="Your first experiment builds them from evidence about your market. You approve them before the run."
          action={<Link className="btn lime" href="/marketing/research">Start your first test</Link>} />
      ) : (<>
        <div className="kpis k3" role="group" aria-label="Persona library">
          <div className="kpi"><span className="eyebrow">Personas</span><b>{num(all.length)}</b></div>
          <div className="kpi"><span className="eyebrow">Segments</span><b>{num(segments.length)}</b></div>
          <div className="kpi"><span className="eyebrow">Updated from real results</span><b>{num(learned)}</b></div>
        </div>
        {segments.length > 1 && (
          <nav className="row" aria-label="Filter by segment" style={{ gap: 6, flexWrap: "wrap" }}>
            <Link className={"btn sm" + (!segment ? " dark" : " ghost")} href="/marketing/personas" aria-current={!segment ? "page" : undefined}>All</Link>
            {segments.map((s) => <Link key={s} className={"btn sm" + (segment === s ? " dark" : " ghost")} href={`/marketing/personas?segment=${encodeURIComponent(s)}`} aria-current={segment === s ? "page" : undefined}>{s}</Link>)}
          </nav>
        )}
        {groups.map((g, n) => (
          <section key={g} className="panel" aria-labelledby={`seg-${n}`}>
            <div className="panel-h"><h2 className="h2" id={`seg-${n}`}>{g}</h2><span className="small muted">{num(shown.filter((p) => p.segment === g).length)}</span></div>
            <div className="pad g2">
              {shown.filter((p) => p.segment === g).map((p) => (
                <article key={p.id} className="panel" style={{ padding: 16 }} aria-label={p.label}>
                  <div className="stack s8">
                    <div className="row" style={{ justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                      <b>{p.label}</b>
                      <span className="row" style={{ gap: 4 }}>
                        <span className="tag ghost">{ORIGIN[p.origin]}</span>
                        {p.groundingVersion > 0 && <span className="tag lime">Updated from results · v{p.groundingVersion}</span>}
                      </span>
                    </div>
                    <span className="small">{p.role} · {p.demographics.industry} · {p.demographics.companySize} · {p.demographics.location}</span>
                    <dl className="small" style={{ margin: 0 }}>
                      <dt className="muted">Needs</dt><dd style={{ margin: "0 0 6px" }}>{p.needs}</dd>
                      <dt className="muted">Habits</dt><dd style={{ margin: "0 0 6px" }}>{p.habits}</dd>
                      <dt className="muted">Objections</dt><dd style={{ margin: 0 }}>{p.objections}</dd>
                    </dl>
                    {profileRows(p).length > 0 && (
                      <dl className="small" style={{ margin: 0 }} aria-label="How they buy">
                        {profileRows(p).map((r) => <div key={r.key}><dt className="muted">{r.label}{r.assumed && <span className="tag ghost" style={{ marginLeft: 6 }}>Assumed</span>}</dt><dd style={{ margin: "0 0 6px" }}>{r.value}</dd></div>)}
                      </dl>
                    )}
                    {p.evidence.length > 0 && (
                      <details className="small"><summary>Evidence ({p.evidence.length})</summary>
                        <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                          {p.evidence.slice(0, 8).map((e, i) => (
                            <li key={i}>{e.url ? <a href={e.url} target="_blank" rel="noopener noreferrer nofollow">{e.title}</a> : e.title}{e.publishedAt ? ` · ${e.publishedAt}` : ""}</li>
                          ))}
                        </ul>
                      </details>
                    )}
                    <span className="small muted">Last changed {when(p.updatedAt)}</span>
                  </div>
                </article>
              ))}
            </div>
          </section>
        ))}
        <p className="small muted" style={{ margin: 0 }}>To change a persona, open an experiment that’s waiting for approval and edit its focus group. Changes are approved before a run uses them.</p>
      </>)}
    </div>
  );
}
