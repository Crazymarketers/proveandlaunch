/**
 * Pipeline view (client): board, table and follow-ups. Salespeople see their own leads; the owner sees everyone's.
 */
"use client";
import { PartLink as Link } from "@/components/parts/PartLink";
import { useEffect, useMemo, useState, type DragEvent } from "react";
import { useToast } from "@/components/ui/Toast";
import { STAGES, stageLabel, useStageMove } from "@/components/sales/StageMove";
import { useCallDock } from "@/components/sales/CallDock";

type Lead = { id: string; name: string; title: string; company: string; stage: string; valueCents: number; outcome: string; nextStep: string; nextAt: string;
  overdue: boolean; owner: string; why: string; callable: boolean };
const money = (c: number) => (c ? "$" + Math.round(c / 100).toLocaleString("en-US") : "—");
const OPEN = new Set(["new", "contacted", "meeting", "proposal"]);

/** Renders the pipeline in the chosen view. */
type Quick = "all" | "high" | "follow";
type Sort = "default" | "value" | "next";
/** The view a person saved on this device: search, owner, quick filter and order. Preferences only, never data. */
const VIEW_KEY = "pal-pipeline-view-v1";

/** The pipeline as a board, table, follow-up list or accounts view, with drag to move a stage. */
export function PipelineView({ view, team, leads }: { view: "board" | "table" | "follow" | "accounts"; team: boolean; leads: Lead[] }) {
  const { move, drawer } = useStageMove();
  const { start, dock, busy } = useCallDock();
  const toast = useToast();
  const [q, setQ] = useState("");
  const [owner, setOwner] = useState("");
  const [quick, setQuick] = useState<Quick>("all");
  const [sort, setSort] = useState<Sort>("default");
  // The saved view lives in this browser only; it is read after the first paint so server and client render the same HTML.
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      try {
        const v = JSON.parse(localStorage.getItem(VIEW_KEY) ?? "null") as { q?: string; owner?: string; quick?: Quick; sort?: Sort } | null;
        if (v) { setQ(String(v.q ?? "").slice(0, 100)); setOwner(String(v.owner ?? "")); if (["all", "high", "follow"].includes(v.quick ?? "")) setQuick(v.quick!); if (["default", "value", "next"].includes(v.sort ?? "")) setSort(v.sort!); }
      } catch { /* a broken saved view is ignored */ }
    });
    return () => cancelAnimationFrame(id);
  }, []);
  const saveView = () => { try { localStorage.setItem(VIEW_KEY, JSON.stringify({ q, owner, quick, sort })); toast("View saved on this device"); } catch { toast("This browser didn’t let us save the view."); } };
  const owners = useMemo(() => [...new Set(leads.map((l) => l.owner))].sort(), [leads]);
  // "High value": the top quarter of open deals by value (at least $5,000).
  const highBar = useMemo(() => {
    const v = leads.filter((l) => OPEN.has(l.stage) && l.valueCents > 0).map((l) => l.valueCents).sort((a, b) => a - b);
    return Math.max(500_000, v.length ? v[Math.floor(v.length * 0.75)] : Infinity);
  }, [leads]);
  const [dragId, setDragId] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    const list = leads.filter((l) => (!s || `${l.name} ${l.company} ${l.why}`.toLowerCase().includes(s)) && (!owner || l.owner === owner)
      && (quick === "all" || (quick === "high" ? l.valueCents >= highBar : OPEN.has(l.stage) && (l.overdue || !l.nextAt))));
    if (sort === "value") return [...list].sort((a, b) => b.valueCents - a.valueCents);
    if (sort === "next") return [...list].sort((a, b) => (a.nextAt ? (a.overdue ? 0 : 1) : 2) - (b.nextAt ? (b.overdue ? 0 : 1) : 2));
    return list;
  }, [leads, q, owner, quick, sort, highBar]);
  const accounts = useMemo(() => {
    const m = new Map<string, { company: string; leads: Lead[] }>();
    for (const l of shown) { const a = m.get(l.company) ?? { company: l.company, leads: [] }; a.leads.push(l); m.set(l.company, a); }
    return [...m.values()].map((a) => ({ ...a, open: a.leads.filter((l) => OPEN.has(l.stage)).reduce((x, l) => x + l.valueCents, 0), overdue: a.leads.some((l) => l.overdue) }))
      .sort((a, b) => b.open - a.open || a.company.localeCompare(b.company));
  }, [shown]);
  const follow = shown.filter((l) => OPEN.has(l.stage) && l.nextAt);
  const tabs: [typeof view, string, number][] = [["board", "Board", shown.length], ["table", "Table", shown.length], ["follow", "Follow-ups", follow.length], ["accounts", "Accounts", accounts.length]];

  const drop = (stage: string) => (e: DragEvent) => {
    e.preventDefault(); setOver(null);
    const l = leads.find((x) => x.id === (dragId ?? e.dataTransfer.getData("text/plain")));
    setDragId(null);
    if (l && l.stage !== stage) move(l, stage);
  };

  return (
    <div className="stack s20">
      <div className="ph"><div className="ph-l"><span className="eyebrow">Pipeline{team ? " · whole team" : ""}</span><h1 className="h1">{team ? "Team pipeline" : "My leads"}</h1></div>
        <div className="ph-r"><Link className="btn lime" href="/sales/lists">Add leads from a list</Link><Link className="btn ghost" href="/sales/import">Import your own leads</Link></div></div>
      <nav className="tabs" aria-label="Pipeline views">
        {tabs.map(([k, l, n]) => <Link key={k} className={"tab" + (view === k ? " on" : "")} aria-current={view === k ? "page" : undefined} href={k === "board" ? "/sales/pipeline" : `/sales/pipeline?view=${k}`} style={{ textDecoration: "none" }}>{l}<span className="num">{n}</span></Link>)}
      </nav>

      {leads.length === 0 ? (
        <section className="panel empty">
          <span className="eyebrow">No leads yet</span>
          <h2 className="h2">{team ? "Nobody on the team has a lead yet" : "You don’t have any leads yet"}</h2>
          <span className="small" style={{ maxWidth: 440 }}>Pick people from a prospect list and add them as leads. They show up here by stage.</span>
          <Link className="btn" href="/sales/lists">Open prospect lists</Link>
          <Link className="btn ghost" href="/sales/import">Import your own leads</Link>
        </section>
      ) : (
        <>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <input className="input" style={{ width: 240, minHeight: 40, maxWidth: "100%" }} placeholder="Search name, company, signal…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search leads" />
            {team && <select className="select" style={{ width: 170, minHeight: 40 }} value={owner} onChange={(e) => setOwner(e.target.value)} aria-label="Owner">
              <option value="">All owners</option>{owners.map((o) => <option key={o}>{o}</option>)}</select>}
            <div className="seg" role="group" aria-label="Quick filter">{([["all", "All"], ["high", "High value"], ["follow", "Needs follow-up"]] as [Quick, string][]).map(([k, l]) =>
              <button key={k} type="button" className={quick === k ? "on" : ""} aria-pressed={quick === k} onClick={() => setQuick(k)}>{l}</button>)}</div>
            <select className="select" style={{ width: 170, minHeight: 40 }} value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label="Order">
              <option value="default">Newest activity</option><option value="value">Highest value</option><option value="next">Next follow-up</option></select>
            <button type="button" className="btn ghost sm" onClick={saveView}>Save view</button>
          </div>
          {view === "board" && <span className="small muted">Drag a card to another stage, or open it to change the stage.</span>}

          {view === "board" && (
            <div className="kanban">
              {STAGES.map(([k, label]) => {
                const cards = shown.filter((l) => l.stage === k);
                return (
                  <section key={k} className={"kcol" + (over === k ? " over" : "")} aria-label={`${label}, ${cards.length}`}
                    onDragOver={(e) => { e.preventDefault(); setOver(k); }} onDragLeave={() => setOver((o) => (o === k ? null : o))} onDrop={drop(k)}>
                    <div className="kcol-h"><b>{label}</b><span className="num small muted">{cards.length} · {money(cards.reduce((a, l) => a + l.valueCents, 0))}</span></div>
                    <div className="kcol-b">
                      {cards.map((l) => (
                        <Link key={l.id} href={`/sales/leads/${l.id}`} className="kcard" draggable onDragStart={(e) => { setDragId(l.id); e.dataTransfer.setData("text/plain", l.id); }} onDragEnd={() => setDragId(null)}>
                          <span className="row between" style={{ flexWrap: "nowrap" }}><b>{l.company}</b><span className="num small">{money(l.valueCents)}</span></span>
                          <span className="small muted">{l.name} · {l.title}</span>
                          <span className="row between"><span className={l.overdue ? "tag alert" : "tag ghost"}>{l.nextAt || "No follow-up"}</span>{team && <span className="tiny muted">{l.owner}</span>}</span>
                          {l.outcome && <span className="tiny">Last call: {l.outcome}</span>}
                        </Link>
                      ))}
                      {!cards.length && <span className="tiny muted" style={{ padding: 8 }}>Nothing here</span>}
                    </div>
                  </section>
                );
              })}
            </div>
          )}

          {view === "table" && (shown.length ? (
            <div className="tbl-wrap" role="region" aria-label="Leads" tabIndex={0}>
              <table className="tbl">
                <thead><tr><th>Lead</th><th>Company</th><th>Sales stage</th><th>Last call outcome</th><th className="r">Value</th>{team && <th>Owner</th>}<th>Next follow-up</th><th><span className="sr-only">Call</span></th></tr></thead>
                <tbody>{shown.map((l) => (
                  <tr key={l.id}>
                    <td className="nm"><Link href={`/sales/leads/${l.id}`}>{l.name}</Link><small>{l.title}</small></td>
                    <td>{l.company}</td>
                    <td><select className="select" style={{ minHeight: 34, width: 160 }} value={l.stage} onChange={(e) => move(l, e.target.value)} aria-label={`Stage for ${l.name}`}>
                      {STAGES.map(([k, label]) => <option key={k} value={k}>{label}</option>)}</select></td>
                    <td className="small">{l.outcome || "—"}</td>
                    <td className="r num">{money(l.valueCents)}</td>
                    {team && <td className="small">{l.owner}</td>}
                    <td className="small"><span className={l.overdue ? "tag alert" : undefined}>{l.nextAt || "—"}</span></td>
                    <td>{l.callable && OPEN.has(l.stage) && <button type="button" className="btn ghost sm" disabled={busy} onClick={() => start(l.id)} aria-label={`Call ${l.name}`}>Call</button>}</td>
                  </tr>))}
                </tbody>
              </table>
            </div>
          ) : <div className="panel empty"><b>No leads match</b><button type="button" className="btn ghost sm" onClick={() => setQ("")}>Clear search</button></div>)}

          {view === "accounts" && (accounts.length ? (
            <div className="tbl-wrap" role="region" aria-label="Accounts" tabIndex={0}>
              <table className="tbl">
                <thead><tr><th>Account</th><th className="num">Leads</th><th>Stages</th><th className="r">Open value</th>{team && <th>Owners</th>}<th>Next follow-up</th></tr></thead>
                <tbody>{accounts.map((a) => {
                  const next = a.leads.filter((l) => l.nextAt).sort((x, y) => Number(y.overdue) - Number(x.overdue))[0];
                  return (
                    <tr key={a.company}>
                      <td className="nm"><b>{a.company}</b><small>{a.leads.map((l) => l.name).join(", ")}</small></td>
                      <td className="num">{a.leads.length}</td>
                      <td className="small">{[...new Set(a.leads.map((l) => stageLabel(l.stage)))].join(" · ")}</td>
                      <td className="r num">{money(a.open)}</td>
                      {team && <td className="small">{[...new Set(a.leads.map((l) => l.owner))].join(", ")}</td>}
                      <td className="small">{next ? <Link href={`/sales/leads/${next.id}`} className={next.overdue ? "tag alert" : undefined}>{next.nextAt}</Link> : "—"}</td>
                    </tr>
                  );
                })}</tbody>
              </table>
            </div>
          ) : <div className="panel empty"><b>No accounts match</b><button type="button" className="btn ghost sm" onClick={() => { setQ(""); setQuick("all"); setOwner(""); }}>Clear filters</button></div>)}

          {view === "follow" && (
            <div className="stack s20">
              {follow.some((l) => l.overdue) && (
                <section className="panel" style={{ borderColor: "#EFC2AE" }}>
                  <div className="panel-h" style={{ background: "#FFF1EA" }}><h2 className="h2">Overdue follow-ups · {follow.filter((l) => l.overdue).length}</h2></div>
                  <div className="list">{follow.filter((l) => l.overdue).map((l) => (
                    <Link key={l.id} className="li btnli" href={`/sales/leads/${l.id}`} style={{ textDecoration: "none", color: "#111" }}><span className="tag alert">{l.nextAt.replace("Overdue · ", "")}</span>
                      <span className="grow"><b>{l.nextStep || "Follow up"} · {l.name}, {l.company}</b><small>{stageLabel(l.stage)}{team ? ` · ${l.owner}` : ""}</small></span><span className="btn ghost sm">Open</span></Link>))}
                  </div>
                </section>
              )}
              <section className="panel">
                <div className="panel-h"><h2 className="h2">Coming up</h2><span className="small muted">Next steps you set when logging calls and meetings</span></div>
                {follow.filter((l) => !l.overdue).length ? (
                  <div className="list">{follow.filter((l) => !l.overdue).map((l) => (
                    <Link key={l.id} className="li btnli" href={`/sales/leads/${l.id}`} style={{ textDecoration: "none", color: "#111" }}><b className="num" style={{ minWidth: 120 }}>{l.nextAt}</b>
                      <span className="grow"><b>{l.nextStep || "Follow up"} · {l.name}</b><small>{l.company} · {stageLabel(l.stage)}{team ? ` · ${l.owner}` : ""}</small></span></Link>))}
                  </div>
                ) : <div className="panel empty" style={{ border: 0 }}><b>Nothing scheduled</b><span className="small muted">Set a next step when you log a call and it shows up here.</span></div>}
              </section>
            </div>
          )}
        </>
      )}
      {drawer}
      {dock}
    </div>
  );
}
