/**
 * Prospect search view (client): filters, results, saved signal searches and add-to-list.
 */
"use client";
import { PartLink as Link } from "@/components/parts/PartLink";
import { useEffect, useRef, useState, useTransition, type FormEvent } from "react";
import { useAddToList } from "@/components/sales/AddToList";
import { Drawer } from "@/components/business/Drawer";
import { Field } from "@/components/ui/Field";
import { useRun } from "@/components/console/useRun";
import { addMatchesToList, deleteSignalSearch, openSignalSearch, saveSignalSearch, searchCompanies, setSignalSearchPaused } from "../actions";

type Row = { id: string; name: string; industry: string; city: string; staff: number; why: string; people: number; inList: boolean; isNew?: boolean };
/** A saved signal search as the page shows it. */
export type Saved = { id: string; name: string; why: string; cadence: "daily" | "weekly"; paused: boolean; pausedReason: string | null; failing: boolean; newMatches: number; matches: number; lastRun: string | null };
const LOCATIONS = ["TX", "Austin, TX", "Dallas, TX", "Houston, TX", "San Antonio, TX", "Fort Worth, TX", ""];
const SIGNALS: [string, string][] = [["hiring", "Hiring now"], ["expanding", "Opened a new location"], ["website", "New or updated website"]];
const POSTED: [string, string][] = [["", "Any time"], ["7", "Last 7 days"], ["14", "Last 14 days"], ["30", "Last 30 days"]];
/** "bookkeeper, office manager" → ["bookkeeper", "office manager"] (up to five). */
const items = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean).slice(0, 5);

/** Renders prospect search. */
export function SearchView({ lists, industries, sizes, revealCredits, saved, open }: {
  lists: { id: string; name: string }[]; industries: string[]; sizes: string[]; revealCredits: number; saved: Saved[]; open: string | null;
}) {
  const [ind, setInd] = useState(industries[0]);
  const [loc, setLoc] = useState("TX");
  const [size, setSize] = useState("");
  const [kw, setKw] = useState("");
  const [roles, setRoles] = useState("");
  const [tech, setTech] = useState("");
  const [posted, setPosted] = useState("");
  const [sig, setSig] = useState<Record<string, boolean>>({});
  const [rows, setRows] = useState<Row[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [sel, setSel] = useState<Record<string, boolean>>({});
  const [loading, start] = useTransition();
  /** The saved search whose matches are showing, or null for a normal search. */
  const [viewing, setViewing] = useState<{ id: string; name: string } | null>(null);
  const [last, setLast] = useState<Record<string, unknown> | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState("");
  const [cadence, setCadence] = useState<"daily" | "weekly">("daily");
  const [saveErr, setSaveErr] = useState<{ field?: string; msg: string } | null>(null);
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const { run: act, fire, pending } = useRun();
  const add = useAddToList(lists);
  const picked = (rows ?? []).filter((r) => sel[r.id] && !r.inList).map((r) => r.id);
  const notInList = (rows ?? []).filter((r) => !r.inList).length;
  const opened = useRef(false);

  function filters() {
    return { industry: ind as "Software", location: loc || undefined, size: (size || undefined) as "1–10" | undefined, keywords: kw.trim() || undefined,
      signals: SIGNALS.filter(([k]) => sig[k]).map(([k]) => k as "hiring"),
      ...(items(roles).length ? { hiringFor: items(roles) } : {}), ...(items(tech).length ? { technologies: items(tech) } : {}),
      ...(posted ? { postedWithinDays: Number(posted) } : {}) };
  }
  function describe() {
    return [items(roles).length ? `Hiring ${items(roles).join(" or ")}` : "", items(tech).length ? `Uses ${items(tech).join(" or ")}` : "",
      ind, loc ? (loc === "TX" ? "Texas" : loc) : "Anywhere", size ? `${size} staff` : ""].filter(Boolean).join(" · ");
  }

  function runSearch(e?: FormEvent) {
    e?.preventDefault();
    setErr(null);
    const f = filters();
    start(async () => {
      try {
        const r = await searchCompanies(f);
        if (!r.ok) { setErr(r.error); setRows(null); return; }
        setRows(r.rows); setSel({}); setViewing(null); setLast(f); setLabel(describe());
      } catch { setErr("We couldn’t reach the company data just now. Nothing was charged. Try again."); setRows(null); }
    });
  }
  function openSaved(s: { id: string; name: string }) {
    setErr(null); setConfirmDel(null);
    start(async () => {
      try {
        const r = await openSignalSearch({ searchId: s.id });
        if (!r.ok) { setErr(r.error); setRows(null); return; }
        setRows(r.rows); setSel({}); setViewing({ id: s.id, name: r.name }); setLabel(r.why);
      } catch { setErr("We couldn’t open that saved search just now. Try again."); setRows(null); }
    });
  }
  // A link from a notification (?saved=<id>) opens that search's matches.
  useEffect(() => {
    if (opened.current || !open) return;
    const s = saved.find((x) => x.id === open);
    if (!s) return;
    const t = setTimeout(() => { opened.current = true; openSaved(s); }, 0);
    return () => clearTimeout(t);
  });

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!saveName.trim()) { setSaveErr({ field: "name", msg: "Name the search." }); return; }
    setSaveErr(null);
    await act(saveSignalSearch({ name: saveName.trim(), filters: last, cadence, companyIds: (rows ?? []).map((r) => r.id) }),
      { onOk: () => { setSaveOpen(false); setSaveName(""); }, onFail: (r) => setSaveErr({ field: r.field === "name" ? "name" : undefined, msg: r.error }) });
  }
  const clear = () => { setSize(""); setKw(""); setSig({}); setLoc("TX"); setRoles(""); setTech(""); setPosted(""); };
  const addAll = () => viewing && fire(addMatchesToList({ searchId: viewing.id }), { onOk: () => setRows((rs) => rs?.map((r) => ({ ...r, inList: true, isNew: false })) ?? null) });

  return (
    <div className="stack s20">
      <div className="ph"><div className="ph-l"><span className="eyebrow">Prospect search · find companies that look like your best customers</span><h1 className="h1">Find prospects</h1></div>
        <div className="ph-r"><Link className="btn" href="/sales/lists">Prospect lists</Link><span className="tag">Data refreshed when you search</span>
          {viewing ? (
            <button type="button" className="btn lime" disabled={!notInList || pending} onClick={addAll}>{pending ? "Adding…" : notInList ? `Add ${notInList} to “${viewing.name}”` : "All in a list"}</button>
          ) : (
            <button type="button" className="btn lime" disabled={!picked.length} onClick={() => add.open({ companyIds: picked, label: `${picked.length} ${picked.length === 1 ? "company" : "companies"}`, done: () => { setRows((rs) => rs?.map((r) => (picked.includes(r.id) ? { ...r, inList: true } : r)) ?? null); setSel({}); } })}>
              {picked.length ? `Add ${picked.length} to a list` : "Add to a list"}</button>
          )}</div></div>
      <div className="split r">
        <div className="stack s20">
          <form className="panel" onSubmit={runSearch} noValidate aria-labelledby="who">
            <div className="panel-h"><h2 className="h2" id="who">Who are you looking for?</h2></div>
            <div className="stack" style={{ padding: 16, gap: 16 }}>
              <div className="field"><label htmlFor="f-ind">Industry</label><select id="f-ind" className="select" value={ind} onChange={(e) => setInd(e.target.value)}>{industries.map((o) => <option key={o}>{o}</option>)}</select></div>
              <div className="field"><label htmlFor="f-loc">Location</label><select id="f-loc" className="select" value={loc} onChange={(e) => setLoc(e.target.value)}>{LOCATIONS.map((o) => <option key={o} value={o}>{o === "TX" ? "Texas" : o || "Anywhere in the US"}</option>)}</select></div>
              <div className="field"><label htmlFor="f-size">Company size</label><select id="f-size" className="select" value={size} onChange={(e) => setSize(e.target.value)}><option value="">Any size</option>{sizes.map((o) => <option key={o} value={o}>{o} staff</option>)}</select></div>
              <div className="field"><label htmlFor="f-kw">Keywords</label><input id="f-kw" className="input" maxLength={120} placeholder="e.g. whitening, financing" value={kw} onChange={(e) => setKw(e.target.value)} /></div>
              <fieldset style={{ border: 0, padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 8 }}>
                <legend className="eyebrow" style={{ marginBottom: 8 }}>Buying signals</legend>
                {SIGNALS.map(([k, l]) => <label key={k} className="row" style={{ gap: 8 }}><input type="checkbox" checked={!!sig[k]} onChange={() => setSig({ ...sig, [k]: !sig[k] })} style={{ width: 18, height: 18, accentColor: "#111" }} /><span className="small">{l}</span></label>)}
              </fieldset>
              <div className="field"><label htmlFor="f-roles">Hiring for</label><input id="f-roles" className="input" maxLength={300} placeholder="e.g. bookkeeper, office manager" value={roles} onChange={(e) => setRoles(e.target.value)} aria-describedby="f-roles-h" /><span className="help" id="f-roles-h">Job titles, separated by commas. Up to five.</span></div>
              <div className="field"><label htmlFor="f-tech">Uses</label><input id="f-tech" className="input" maxLength={300} placeholder="e.g. QuickBooks, Dentrix" value={tech} onChange={(e) => setTech(e.target.value)} aria-describedby="f-tech-h" /><span className="help" id="f-tech-h">Software or tools named in their job posts.</span></div>
              <div className="field"><label htmlFor="f-posted">Job posted</label><select id="f-posted" className="select" value={posted} onChange={(e) => setPosted(e.target.value)}>{POSTED.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
              <button type="submit" className="btn" disabled={loading}>{loading ? "Searching…" : "Search"}</button>
              <span className="tiny muted">Searching is free. Contact details are revealed one person at a time on the company page, for {revealCredits} {revealCredits === 1 ? "credit" : "credits"} each.</span>
            </div>
          </form>

          <section className="panel" aria-labelledby="saved-h">
            <div className="panel-h"><div className="stack s4"><h2 className="h2" id="saved-h">Saved searches</h2><span className="small muted">Checked on a schedule. New matches show here.</span></div></div>
            {saved.length ? (
              <div className="list">{saved.map((s) => (
                <div key={s.id} className={"li" + (viewing?.id === s.id ? " on" : "")} style={{ flexDirection: "column", alignItems: "stretch", gap: 6, padding: "12px 16px", borderBottom: "1px solid #E4E2DC", background: viewing?.id === s.id ? "#F7FCD9" : undefined }}>
                  <button type="button" className="linkbtn" onClick={() => openSaved(s)} aria-label={`Show matches for ${s.name}${s.newMatches ? `, ${s.newMatches} new` : ""}`}>
                    <span className="row" style={{ gap: 8, justifyContent: "space-between" }}><b>{s.name}</b>{s.newMatches > 0 && <span className="tag lime">{s.newMatches} new</span>}</span>
                  </button>
                  <span className="small muted">{s.why}</span>
                  <span className="row" style={{ gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                    {s.paused ? <span className="tag alert">Paused{s.pausedReason ? ` · ${s.pausedReason}` : ""}</span>
                      : s.failing ? <span className="tag alert">Couldn’t check last time · retrying</span>
                      : <span className="tiny muted">{s.cadence === "daily" ? "Daily" : "Weekly"} · {s.matches} found{s.lastRun ? ` · checked ${s.lastRun}` : ""}</span>}
                    <span className="grow" />
                    <button type="button" className="btn quiet sm" disabled={pending} onClick={() => fire(setSignalSearchPaused({ searchId: s.id, paused: !s.paused }))}>{s.paused ? "Resume" : "Pause"}</button>
                    {confirmDel === s.id
                      ? <><button type="button" className="btn sm" disabled={pending} onClick={() => fire(deleteSignalSearch({ searchId: s.id }), { onOk: () => { setConfirmDel(null); if (viewing?.id === s.id) { setViewing(null); setRows(null); } } })}>Delete “{s.name}”</button>
                        <button type="button" className="btn quiet sm" onClick={() => setConfirmDel(null)}>Keep</button></>
                      : <button type="button" className="btn quiet sm" onClick={() => setConfirmDel(s.id)}>Delete</button>}
                  </span>
                </div>))}
              </div>
            ) : (
              <div className="panel empty" style={{ border: 0 }}><b>No saved searches yet</b><span className="small muted">Run a search, then save it. We’ll check it every day and tell you when new companies match.</span></div>
            )}
          </section>
        </div>

        <section className="panel" aria-live="polite">
          <div className="panel-h"><div className="stack s4"><h2 className="h2">{rows && !loading ? (viewing ? `${viewing.name} · ${rows.length} ${rows.length === 1 ? "match" : "matches"}` : `${rows.length} ${rows.length === 1 ? "company" : "companies"} found`) : "Results"}</h2>
            <span className="small muted">{rows && !loading ? label : "Matches show here with the reason each one fits."}</span></div>
            {rows && !loading && (viewing
              ? <button type="button" className="btn quiet sm" onClick={() => { setViewing(null); setRows(null); }}>Back to search</button>
              : last && <button type="button" className="btn sm" onClick={() => { setSaveName(label.slice(0, 120)); setSaveErr(null); setSaveOpen(true); }}>Save this search</button>)}
          </div>
          {loading ? (
            <div className="stack" style={{ padding: 16, gap: 8 }} aria-busy="true" aria-label="Searching">{[1, 2, 3, 4, 5].map((i) => <span key={i} className="sk" style={{ height: 44, display: "block" }} />)}</div>
          ) : err ? (
            <div className="panel empty" style={{ border: 0 }} role="alert"><span className="eyebrow">{viewing ? "Couldn’t open" : "Search didn’t finish"}</span><h3 className="h3">{err}</h3><span className="small muted">Your filters are kept.</span><button type="button" className="btn" onClick={() => (viewing ? openSaved(viewing) : runSearch())}>Try again</button></div>
          ) : !rows ? (
            <div className="panel empty" style={{ border: 0 }}><span className="eyebrow">Start here</span><h3 className="h3">Pick an industry and a place, then search.</h3><span className="small muted">Companies already on your do-not-contact list are left out.</span></div>
          ) : !rows.length ? (
            viewing
              ? <div className="panel empty" style={{ border: 0 }}><span className="eyebrow">Nothing yet</span><h3 className="h3">No new companies have matched this search yet.</h3><span className="small muted">We check it on its schedule and tell you as soon as one does.</span><button type="button" className="btn" onClick={() => { setViewing(null); setRows(null); }}>Back to search</button></div>
              : <div className="panel empty" style={{ border: 0 }}><span className="eyebrow">No matches</span><h3 className="h3">No companies match all of these filters.</h3><span className="small muted">Try a wider size range or remove a buying signal.</span><button type="button" className="btn" onClick={clear}>Clear filters</button></div>
          ) : (
            <div className="tbl-wrap" role="region" aria-label="Companies found" tabIndex={0} style={{ border: 0 }}>
              <table className="tbl">
                <thead><tr><th><span className="sr-only">Select</span></th><th>Company</th><th>Size</th><th>Why they match</th><th>People found</th><th><span className="sr-only">Open</span></th></tr></thead>
                <tbody>{rows.map((p) => (
                  <tr key={p.id} className={sel[p.id] ? "sel" : undefined}>
                    <td><input type="checkbox" checked={!!sel[p.id] || p.inList} disabled={p.inList || !!viewing} onChange={() => setSel({ ...sel, [p.id]: !sel[p.id] })} aria-label={`Select ${p.name}`} style={{ width: 18, height: 18, accentColor: "#111" }} /></td>
                    <td className="nm">{p.name}{p.isNew && <> <span className="tag lime">New</span></>}<small>{p.industry}{p.city ? ` · ${p.city}` : ""}</small></td>
                    <td className="small">{p.staff ? `${p.staff} staff` : "—"}</td>
                    <td className="small">{p.why}</td>
                    <td><span className={p.inList ? "tag ok" : "tag"}>{p.inList ? "In a list" : p.people ? `${p.people} people` : "Pick people"}</span></td>
                    <td><Link className="btn sm" href={`/sales/prospects/${p.id}`} aria-label={`View ${p.name}`}>View company</Link></td>
                  </tr>))}
                </tbody>
              </table>
            </div>
          )}
          <span className="tiny muted" style={{ display: "block", padding: "12px 16px" }}>Companies on your do-not-contact list are left out. Ones already in a list are marked.</span>
        </section>
      </div>
      {add.drawer}
      <Drawer open={saveOpen} onClose={() => setSaveOpen(false)} title="Save this search" onSubmit={save} focusId="ss-name">
        <p className="small muted">{label}</p>
        <Field label="Name" id="ss-name" error={saveErr?.field === "name" ? saveErr.msg : undefined}>
          {(p) => <input {...p} className="input" maxLength={120} value={saveName} onChange={(e) => setSaveName(e.target.value)} placeholder="Texas companies hiring bookkeepers" />}
        </Field>
        <Field label="Check for new matches" id="ss-cad">
          {(p) => <select {...p} className="select" value={cadence} onChange={(e) => setCadence(e.target.value as "daily")}><option value="daily">Every day</option><option value="weekly">Every week</option></select>}
        </Field>
        <span className="small muted">The {rows?.length ?? 0} companies showing now are your starting point. We’ll tell you about new ones.</span>
        {saveErr && saveErr.field !== "name" && <p className="ferr" role="alert">{saveErr.msg}</p>}
        <div className="row">
          <button type="submit" className="btn lime" disabled={pending}>{pending ? "Saving…" : "Save search"}</button>
          <button type="button" className="btn quiet" onClick={() => setSaveOpen(false)}>Cancel</button>
        </div>
      </Drawer>
    </div>
  );
}
