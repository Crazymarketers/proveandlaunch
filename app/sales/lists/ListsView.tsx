/**
 * Prospect lists view (client): lists, the chosen list's people and "add this list to a sequence".
 */
"use client";
import { PartLink as Link } from "@/components/parts/PartLink";
import { useCallback, useMemo, useState } from "react";
import { useRun } from "@/components/console/useRun";
import { SequenceStart } from "@/components/sales/SequenceStart";
import { createLead, listSequenceReadiness, startSequenceForList } from "../actions";

/** The business's email sequences, for "Add this list to a sequence". mode "none" hides it. */
export type ListSequences = { mode: "own" | "platform" | "demo" | "none"; unreachable: boolean; sequences: { id: string; name: string; active: boolean }[]; rules: readonly string[]; batch: number } | null;

type List = { id: string; name: string; why: string; src: string; srcCls: string; people: number; companies: number; ref: string; on: boolean };
type Row = { contactId: string; name: string; title: string; company: string; why: string; contact: string; leadId: string | null; needsReview: boolean };

/** Renders prospect lists and the chosen list's people, with "add this list to a sequence". */
export function ListsView({ lists, cur, rows, companiesOnly, kpis, seq }: {
  lists: List[]; cur: { id: string; name: string; why: string } | null; rows: Row[]; companiesOnly: { id: string; name: string; city: string; why: string }[]; kpis: [string, string, string][];
  seq: ListSequences;
}) {
  const { run, pending } = useRun();
  const [seqOpen, setSeqOpen] = useState(false);
  const curId = cur?.id ?? "";
  const loadSeq = useCallback((sequenceId: string) => listSequenceReadiness({ listId: curId, sequenceId }), [curId]);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState<Record<string, boolean>>({});
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return rows.filter((r) => !s || r.name.toLowerCase().includes(s) || r.company.toLowerCase().includes(s));
  }, [rows, q]);
  const picked = rows.filter((r) => sel[r.contactId] && !r.leadId).map((r) => r.contactId);

  async function addLeads() {
    const ids = picked;
    await run((async () => {
      let n = 0, last = "";
      for (const id of ids) { const r = await createLead({ contactId: id }); if (r.ok) n++; else last = r.error; }
      if (!n) return { ok: false as const, error: last || "Nothing was added." };
      return { ok: true as const, message: `${n} added to your leads and the Sales Floor${last ? ` · ${ids.length - n} skipped: ${last}` : ""}` };
    })(), { onOk: () => setSel({}) });
  }

  return (
    <>
      <div className="ph">
        <div className="ph-l"><span className="eyebrow">Prospect lists · real buyers matched to what already works</span><h1 className="h1">Prospect lists</h1></div>
        <div className="ph-r">
          <button type="button" className="btn lime" onClick={addLeads} disabled={!picked.length || pending}>{pending ? "Adding…" : picked.length ? `Add ${picked.length} to Sales Floor` : "Add to Sales Floor"}</button>
          <Link className="btn ghost" href="/sales/floor">Open Sales Floor</Link>
        </div>
      </div>
      {lists.length > 0 && (
        <>
          <div className="kpis k4">{kpis.map(([l, v, d]) => <div className="kpi" key={l}><span className="eyebrow">{l}</span><b>{v}</b><span className="delta">{d}</span></div>)}</div>
          <div className="split">
            <section className="panel" aria-label="Your lists">
              <div className="panel-h"><h2 className="h2">Your lists</h2></div>
              <div className="list">
                {lists.map((l) => (
                  <Link key={l.id} href={`/sales/lists?list=${l.id}`} aria-current={l.on ? "true" : undefined} className={"li" + (l.on ? " on" : "")}
                    style={{ textDecoration: "none", borderBottom: "1px solid #E4E2DC", padding: "14px 16px", display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 4, color: "#111", background: l.on ? "#F7FCD9" : undefined }}>
                    <b>{l.name}</b><span className="small muted">{l.why}</span>
                    <span className="row" style={{ gap: 6, flexWrap: "wrap" }}><span className={l.srcCls}>{l.src}</span><span className="tiny muted">{l.people} people · {l.companies} {l.companies === 1 ? "company" : "companies"} · created {l.ref}</span></span>
                  </Link>
                ))}
              </div>
            </section>
            <section className="panel">
              <div className="panel-h">
                <div className="stack s4"><h2 className="h2">{cur?.name}</h2><span className="small muted">{cur?.why}</span></div>
                <input className="input" style={{ maxWidth: 240 }} placeholder="Search name or company" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search this list" />
              </div>
              {shown.length > 0 ? (
                <div className="tbl-wrap" role="region" aria-label="People on this list" tabIndex={0} style={{ border: 0 }}>
                  <table className="tbl">
                    <thead><tr><th><span className="sr-only">Select</span></th><th>Person</th><th>Why they match</th><th>Contact</th><th>Status</th></tr></thead>
                    <tbody>{shown.map((p) => (
                      <tr key={p.contactId} className={sel[p.contactId] ? "sel" : undefined}>
                        <td><input type="checkbox" checked={!!sel[p.contactId] || !!p.leadId} disabled={!!p.leadId} onChange={() => setSel({ ...sel, [p.contactId]: !sel[p.contactId] })} aria-label={`Select ${p.name}`} style={{ width: 18, height: 18, accentColor: "#111" }} /></td>
                        <td className="nm">{p.name}<small>{p.title} · {p.company}</small></td>
                        <td className="small">{p.why}</td>
                        <td className="small">{p.contact}</td>
                        <td>{p.leadId ? <Link className="tag ok" href={`/sales/leads/${p.leadId}`}>Your lead</Link> : <span className={p.needsReview ? "tag alert" : "tag"}>{p.needsReview ? "Needs review" : "New"}</span>}</td>
                      </tr>))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="panel empty" style={{ border: 0 }}>
                  <span className="eyebrow">Nothing here</span>
                  <h3 className="h3">{rows.length ? "No one matches that search" : "No people in this list yet"}</h3>
                  <span className="small muted">{rows.length ? "Try a shorter name or company." : companiesOnly.length ? `${companiesOnly.length} ${companiesOnly.length === 1 ? "company is" : "companies are"} saved here. Open one to pick the people to call.` : "People appear here as soon as someone adds them."}</span>
                </div>
              )}
              {companiesOnly.length > 0 && (
                <div className="list" style={{ borderTop: "1px solid #E4E2DC" }}>
                  {companiesOnly.map((c) => <Link className="li btnli" key={c.id} href={`/sales/prospects/${c.id}`} style={{ textDecoration: "none", color: "#111" }}><span className="grow"><b>{c.name}</b><small>{c.city}{c.why ? ` · ${c.why}` : ""}</small></span><span className="btn sm">Pick people</span></Link>)}
                </div>
              )}
              {cur && rows.length > 0 && seq && seq.mode !== "none" && (
                <div className="stack" style={{ gap: 12, padding: "12px 16px", borderTop: "1px solid #E4E2DC" }}>
                  <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start" }} aria-expanded={seqOpen} aria-controls="list-seq" onClick={() => setSeqOpen(!seqOpen)}>
                    {seqOpen ? "Close" : "Add this list to an email sequence"}
                  </button>
                  {seqOpen && (
                    <div id="list-seq">
                      {seq.unreachable ? <p className="ferr" role="alert" style={{ margin: 0 }}>The sequence service didn’t answer just now. Nothing was changed. Reload the page to try again.</p>
                        : <SequenceStart id="list" sequences={seq.sequences} rules={seq.rules} demo={seq.mode === "demo"} load={loadSeq} pending={pending} secondary
                            verb={`Add up to ${seq.batch} people`} note={`People with a revealed email who haven’t opted out, bounced or unsubscribed are added, up to ${seq.batch} at a time. Anyone new becomes your lead.`}
                            start={(sequenceId) => run(startSequenceForList({ listId: curId, sequenceId, confirmed: true }))} />}
                    </div>
                  )}
                </div>
              )}
              <span className="tiny muted" style={{ display: "block", padding: "12px 16px" }}>People on the do-not-contact list never appear here. Contact details are refreshed every 90 days.</span>
            </section>
          </div>
        </>
      )}
    </>
  );
}
