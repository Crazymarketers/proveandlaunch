/**
 * Design: Sales Floor and dialer (3.5), client part. Three panes: the queue (tabs, priority or newest), the selected
 * person (why now, Call now, quick actions, AI brief, history) and the phone with talking points, objections and the
 * company. Calls use the same click-to-call as the lead page (recording consent is asked by the phone service; with no
 * phone service switched on it's a demo call and nothing is dialled). After a call the rep logs how it went.
 */
"use client";
import { PartLink as Link } from "@/components/parts/PartLink";
import { usePathname, useRouter } from "next/navigation";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { useToast } from "@/components/ui/Toast";
import { useCallDock } from "@/components/sales/CallDock";
import { AutoFollowUpDialog, type AfuPreset } from "@/components/sales/AutoFollowUpDialog";
import { TextDialog } from "@/components/sales/TextDialog";
import { RemindDialog } from "@/components/sales/RemindDialog";
import { addNote, assignLead, disqualify, logCall, setReminder } from "../workspace-actions";
import { prepareCall } from "../actions";

type Q = { id: string; name: string; title: string; company: string; sig: string; score: number; why: string; age: string; contact: string; owner: string; on: boolean };
/** The prospect selected on the Sales Floor, with what the rep needs to call them. */
export type FloorSel = {
  id: string; name: string; title: string; company: string; city: string; industry: string; staff: number; website: string | null; phone: string | null; email: string | null;
  score: number; why: string; stage: string; ownerId: string; ownerName: string; smsConsent: boolean; optedOut: boolean; demo: boolean;
  signal: { text: string; when: string } | null; otherSignals: string[];
  canCall: boolean; callBlocked: string | null; recordCalls: boolean; consentMessage: string;
  brief: { research: string[]; talking: string[]; questions: string[]; next: string } | null;
  objections: { q: string; a: string }[];
  timeline: { k: string; t: string; s: string; w: string; reply: boolean }[];
} | null;
type Props = {
  tab: string; me: string; business: string; readOnly: boolean; isOwner: boolean; myId: string;
  header: { shop: string; searches: number; lastSync: string; newToday: number; ready: number };
  tabs: { k: string; l: string; c: number }[];
  queue: Q[]; signals: { id: string; company: string; why: string; search: string; age: string }[];
  sel: FloorSel; sellers: { id: string; name: string }[];
  afu: { presets: AfuPreset[]; maxTouches: number; canManage: boolean; running: number };
};

/** Call result codes, as in products/launch/sales CALL_RESULT_LABEL (a client file can't import the server-only module). */
const RESULTS: [string, string][] = [["reached", "Spoke to them"], ["voicemail", "Left a voicemail"], ["no_answer", "No answer"], ["gatekeeper", "Got a gatekeeper"], ["wrong_person", "Wrong person"], ["bad_number", "Bad number"], ["do_not_call", "Asked not to be called"]];
const OUTCOMES: [string, string][] = [["interested", "Interested"], ["too_expensive", "Too expensive"], ["not_now", "Not now"], ["wrong_fit", "Wrong fit"]];
const DQ = ["Wrong fit", "No budget", "Already has a vendor", "Asked not to be contacted"];
const initials = (n: string) => n.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
const at = (days: number, h: number) => { const d = new Date(); d.setDate(d.getDate() + days); d.setHours(h, 0, 0, 0); return d; };
const FOLLOW: [string, () => Date][] = [["Today 3:00 PM", () => at(0, 15)], ["Tomorrow 10:00 AM", () => at(1, 10)], ["In 3 days", () => at(3, 10)], ["In 2 weeks", () => at(14, 10)]];

/** The Sales Floor: the rep's queue of people to call next, with the selected prospect's details beside it. */
export function FloorView(p: Props) {
  const router = useRouter();
  const path = usePathname();
  const toast = useToast();
  const { run, fire, pending } = useRun();
  const call = useCallDock();
  const [sort, setSort] = useState<"priority" | "newest">("priority");
  const [lOpen, setLOpen] = useState(true);
  const [rOpen, setROpen] = useState(true);
  const [kTab, setKTab] = useState<"points" | "obj" | "co">("points");
  const [open, setOpen] = useState<"" | "follow" | "assign" | "note" | "dq">("");
  const [dlg, setDlg] = useState<"" | "afu" | "text" | "rem">("");
  const [note, setNote] = useState("");
  const [briefOn, setBriefOn] = useState(true);
  const [dispo, setDispo] = useState<{ result: string | null; outcome: string | null; notes: string; follow: string } | null>(null);
  const s = p.sel;
  const go = (q: Record<string, string>) => {
    const u = new URLSearchParams({ tab: p.tab, ...(s ? { lead: s.id } : {}), ...q });
    router.push(`${path}?${u}`, { scroll: false });
  };
  const queue = sort === "priority" ? p.queue : [...p.queue].reverse();
  const live = call.live;
  const inCall = !!live && live.state !== "ended";
  const ended = live?.state === "ended";
  const mm = `${String(Math.floor(call.secs / 60)).padStart(2, "0")}:${String(call.secs % 60).padStart(2, "0")}`;
  const blocked = () => { if (p.readOnly) { toast("Your account is read-only, so selling is paused until the payment is sorted."); return true; } return false; };

  function callNow() {
    if (!s || blocked()) return;
    if (!s.canCall) { toast(s.callBlocked ?? "You can’t call this person right now."); return; }
    setDispo({ result: null, outcome: null, notes: "", follow: "" });
    call.start(s.id);
  }
  async function saveDispo(next: boolean) {
    if (!s || !dispo) return;
    const f = FOLLOW.find(([l]) => l === dispo.follow);
    const err = await run(logCall({ leadId: s.id, callResult: (dispo.result as "reached") ?? null, outcome: (dispo.outcome as "interested") ?? null, notes: dispo.notes, nextStep: f ? "Follow up" : undefined, nextAt: f ? f[1]().toISOString() : undefined }));
    if (err) { toast(err); return; }
    setDispo(null); call.close();
    if (next) { const i = p.queue.findIndex((q) => q.id === s.id); const n = p.queue[i + 1]; if (n) go({ lead: n.id }); }
  }
  function skip() {
    if (!s) return;
    const i = p.queue.findIndex((q) => q.id === s.id);
    const n = p.queue[i + 1] ?? p.queue[0];
    if (n && n.id !== s.id) go({ lead: n.id }); else toast("That’s everyone in this tab.");
  }

  return (
    <div className="stack bleed">
      <h1 className="sr-only">Sales Floor</h1>
      <div className="floor-top">
        <span className="pill"><span className={"statusdot " + (p.header.shop.includes("not set") ? "off" : "ok")} />{p.header.shop}</span>
        <span className={"pill " + (p.header.searches ? "live" : "")}>{p.header.searches ? <><span className="pulse" />Listening · {p.header.searches} saved {p.header.searches === 1 ? "search" : "searches"}</> : "Not listening"}</span>
        <div className="stat"><span className="eyebrow">Last sync</span><b className="small" style={{ fontFamily: "inherit", fontSize: 13 }}>{p.header.lastSync}</b></div>
        <div className="stat"><span className="eyebrow">New today</span><b>{p.header.newToday}</b></div>
        <div className="stat"><span className="eyebrow">Ready to call</span><b>{p.header.ready}</b></div>
        {!p.header.searches && <span className="row" style={{ gap: 6, marginLeft: "auto" }}><Link className="btn lime sm" href="/sales/prospects">Start listening</Link></span>}
      </div>
      <div className={"floor" + (lOpen ? "" : " lc") + (rOpen ? "" : " rc")}>
        <section className="fpanel" aria-label="Opportunity queue">
          <div className="fpanel-h">
            {lOpen && <><b>Queue</b><div className="seg">{(["priority", "newest"] as const).map((k) => <button key={k} type="button" className={sort === k ? "on" : ""} aria-pressed={sort === k} onClick={() => setSort(k)}>{k === "priority" ? "Priority" : "Newest"}</button>)}</div></>}
            <button type="button" className="iconbtn" style={{ width: 32, height: 32 }} aria-label={lOpen ? "Collapse queue" : "Show queue"} aria-expanded={lOpen} onClick={() => setLOpen(!lOpen)}>
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d={lOpen ? "M15 6l-6 6 6 6" : "M9 6l6 6-6 6"} stroke="currentColor" strokeWidth="2" fill="none" /></svg></button>
          </div>
          {lOpen && <>
            <div className="qtabs" role="tablist">{p.tabs.map((t) => <button key={t.k} type="button" role="tab" aria-selected={p.tab === t.k} className={"qtab" + (p.tab === t.k ? " on" : "")} onClick={() => router.push(`${path}?tab=${t.k}`, { scroll: false })}>{t.l}<span className="c">{t.c}</span></button>)}</div>
            <div className="fpanel-b">
              {queue.map((q) => (
                <button key={q.id} type="button" className={"qi" + (q.on ? " on" : "")} aria-current={q.on ? "true" : undefined} onClick={() => go({ lead: q.id })}>
                  <span className="ini" aria-hidden="true">{initials(q.name)}</span>
                  <span style={{ minWidth: 0 }}>
                    <span className="nm">{q.name}</span>
                    <span className="sub">{q.title} · {q.company}</span>
                    {q.sig && <span className="sig">{q.sig}</span>}
                    <span className="meta"><span className="tiny muted">{q.age}</span><span className="relbar" title={`Priority ${q.score}`}><i style={{ width: `${q.score}%` }} /></span><span className="tiny">{q.contact}</span></span>
                    <span className="tiny muted" style={{ display: "block", marginTop: 6 }}>{q.why}</span>
                    {p.isOwner && q.owner && <span className="tiny" style={{ display: "block", marginTop: 4 }}>{q.owner}</span>}
                  </span>
                </button>
              ))}
              {p.signals.map((x) => (
                <Link key={x.id} className="qi" href={`/sales/prospects/${x.id}`}>
                  <span className="ini" aria-hidden="true">{initials(x.company)}</span>
                  <span style={{ minWidth: 0 }}><span className="nm">{x.company}</span><span className="sig">{x.why}</span>
                    <span className="meta"><span className="tag ghost">Saved search · {x.search}</span><span className="tiny muted">{x.age}</span></span>
                    <span className="tiny muted" style={{ display: "block", marginTop: 6 }}>Not a lead yet. Open the company to pick who to contact.</span></span>
                </Link>
              ))}
              {!queue.length && !p.signals.length && (
                <div className="empty"><b>Nothing here right now</b><span className="small">{p.tab === "new" ? "New companies from your saved searches and fresh signals show here." : p.tab === "follow" ? "No follow-ups due today." : "Add people from Find prospects or Prospect lists, and they show here."}</span></div>
              )}
            </div>
          </>}
        </section>

        <section className="fpanel mid" aria-label="Selected prospect">
          <div className="fpanel-b" style={{ padding: 20, display: "flex", flexDirection: "column", gap: 16 }}>
            {s && dispo && (live || ended) && (
              <div className="dispo">
                <div className="panel-h"><div className="stack s4"><span className="eyebrow">After the call · {s.name}</span><b className="h2">How did it go?</b></div><span className="tag">{mm} · {live?.label ?? "Call ended"}</span></div>
                <div className="pad stack">
                  <div className="field"><span className="flabel">What happened · call result</span><div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                    {RESULTS.map(([k, l]) => <button key={k} type="button" className={"chip" + (dispo.result === k ? " on" : "")} aria-pressed={dispo.result === k} onClick={() => setDispo({ ...dispo, result: dispo.result === k ? null : k })}>{l}</button>)}
                  </div>{dispo.result === "do_not_call" && <span className="help">Saving adds them to the opt-out list and closes the lead. Nobody here will call or text them again.</span>}{dispo.result === "bad_number" && <span className="help">Saving stops anyone here dialling this number again.</span>}</div>
                  <div className="field"><span className="flabel">What the buyer said · outcome tag</span><div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                    {OUTCOMES.map(([k, l]) => <button key={k} type="button" className={"chip" + (dispo.outcome === k ? " on" : "")} aria-pressed={dispo.outcome === k} onClick={() => setDispo({ ...dispo, outcome: dispo.outcome === k ? null : k })}>{l}</button>)}
                  </div><span className="help">You confirm the outcome. AI never marks a lead interested on its own.</span></div>
                  <div className="field"><label htmlFor="sum">Conversation summary</label><textarea id="sum" className="textarea" style={{ minHeight: 84 }} maxLength={2000} value={dispo.notes} onChange={(e) => setDispo({ ...dispo, notes: e.target.value })} /></div>
                  <div className="field"><label htmlFor="fu">Next follow-up</label><select id="fu" className="select" value={dispo.follow} onChange={(e) => setDispo({ ...dispo, follow: e.target.value })}><option value="">None</option>{FOLLOW.map(([l]) => <option key={l}>{l}</option>)}</select></div>
                </div>
                <div className="panel-f"><span className="tiny muted">{inCall ? "Save once the call ends." : "Saved to the lead’s timeline."}</span>
                  <span className="row" style={{ gap: 8 }}><button type="button" className="btn ghost sm" onClick={() => saveDispo(false)} disabled={pending || inCall}>Save</button><button type="button" className="btn lime" onClick={() => saveDispo(true)} disabled={pending || inCall}>Save and call next lead</button></span></div>
              </div>
            )}
            {!s && <div className="empty" style={{ margin: "auto" }}><span className="display d-s">Pick someone to talk to.</span><span className="small">Choose a lead from the queue. New opportunities appear as signals arrive.</span></div>}
            {s && (
              <div className="stack s20">
                <div className="row top-a" style={{ gap: 20, flexWrap: "nowrap" }}>
                  <span className="ini" style={{ width: 96, height: 96, fontSize: 28, flex: "none" }} aria-hidden="true">{initials(s.name)}</span>
                  <div className="grow stack s8">
                    <div className="row" style={{ gap: 8 }}><h2 className="h1" style={{ fontSize: 30 }}>{s.name}</h2><span className="tag">{s.stage}</span>{s.demo && <span className="tiny muted">Demo person</span>}</div>
                    <span className="lead-p" style={{ fontSize: 16 }}>{s.title} · <b>{s.company}</b></span>
                    <div className="row small muted" style={{ gap: 14 }}>{s.staff > 0 && <span>{s.staff.toLocaleString()} employees</span>}{s.industry && <span>{s.industry}</span>}{s.city && <span>{s.city}</span>}</div>
                    <div className="row small" style={{ gap: 16 }}>
                      <Link href={`/sales/leads/${s.id}`}>Lead detail →</Link>
                      {s.phone && <span className="num">{s.phone}</span>}
                      {s.email && <span className="num">{s.email}</span>}
                      {s.optedOut && <span className="tag">Opted out</span>}
                    </div>
                  </div>
                  <div className="stack s4" style={{ alignItems: "center" }}><span className={"score" + (s.score >= 70 ? " hi" : "")} style={{ width: 60, height: 60, fontSize: 18 }}>{s.score}</span><span className="eyebrow">Priority</span></div>
                </div>
                <div className="whynow">
                  <span className="eyebrow">Why now?</span>
                  <h3>{s.signal ? `${s.signal.text}.` : s.why.replace("Ranked for: ", "") + "."}</h3>
                  <div className="row small muted" style={{ gap: 14 }}>{s.signal && <span>Seen {s.signal.when}</span>}<span>{s.why}</span></div>
                  {(s.otherSignals.length > 0) && <div className="stack s4" style={{ marginTop: 4 }}><span className="fact" style={{ alignSelf: "flex-start", background: "#D5F500", color: "#111" }}>Detected facts</span>{s.otherSignals.map((t) => <span className="small" key={t}>• {t}</span>)}</div>}
                </div>
                <button type="button" className={"callnow" + (inCall ? " live" : s.canCall ? "" : " dis")} onClick={inCall ? call.end : callNow} aria-label={inCall ? `End the call with ${s.name}` : `Call ${s.name} now`} aria-disabled={!inCall && !s.canCall} title={!s.canCall ? s.callBlocked ?? "" : ""}>
                  <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z" stroke="currentColor" strokeWidth="2" fill="none" /></svg>
                  {inCall ? `End call · ${mm}` : "Call now"}
                </button>
                {!s.canCall && s.callBlocked && <p className="tiny muted" style={{ marginTop: -8 }}>{s.callBlocked}</p>}
                <div className="act-row">
                  <Link className="btn ghost sm" href={`/sales/leads/${s.id}#email`}>Email</Link>
                  <button type="button" className="btn ghost sm" aria-expanded={open === "follow"} onClick={() => setOpen(open === "follow" ? "" : "follow")}>Schedule follow-up</button>
                  <button type="button" className="btn lime sm" onClick={() => setDlg("afu")}>✦ AI auto follow-up</button>
                  <button type="button" className="btn ghost sm" onClick={() => setDlg("text")}>Text</button>
                  <button type="button" className="btn ghost sm" onClick={() => setDlg("rem")}>Remind me</button>
                  {p.isOwner && <button type="button" className="btn ghost sm" aria-expanded={open === "assign"} onClick={() => setOpen(open === "assign" ? "" : "assign")}>Assign</button>}
                  <button type="button" className="btn ghost sm" aria-expanded={open === "note"} onClick={() => setOpen(open === "note" ? "" : "note")}>Add note</button>
                  <button type="button" className="btn ghost sm" onClick={skip}>Skip</button>
                  <button type="button" className="btn danger sm" aria-expanded={open === "dq"} onClick={() => setOpen(open === "dq" ? "" : "dq")}>Disqualify</button>
                </div>
                {open === "follow" && <div className="panel pad-s row" style={{ gap: 6 }}><span className="small">Follow up</span>{FOLLOW.map(([l, d]) => <button key={l} type="button" className="chip" onClick={() => fire(setReminder({ leadId: s.id, what: "Follow up", at: d().toISOString() }), { onOk: () => setOpen("") })}>{l}</button>)}</div>}
                {open === "assign" && <div className="panel pad-s row" style={{ gap: 6 }}><span className="small">Assign to</span>{p.sellers.filter((x) => x.id !== s.ownerId).map((x) => <button key={x.id} type="button" className="chip" onClick={() => fire(assignLead({ leadId: s.id, to: x.id }), { onOk: () => setOpen("") })}>{x.name}</button>)}</div>}
                {open === "note" && <div className="panel pad-s stack s8"><textarea className="textarea" style={{ minHeight: 70 }} placeholder="Note for the team…" value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} aria-label="Note" />
                  <div className="row between"><span className="tiny muted">Saved to the lead timeline</span><button type="button" className="btn sm" disabled={pending} onClick={() => fire(addNote({ leadId: s.id, notes: note }), { onOk: () => { setNote(""); setOpen(""); } })}>Save note</button></div></div>}
                {open === "dq" && <div className="panel pad-s row" style={{ gap: 6 }}><span className="small">Reason</span>{DQ.map((d) => <button key={d} type="button" className="chip" onClick={() => fire(disqualify({ leadId: s.id, reason: d }), { onOk: () => { setOpen(""); skip(); } })}>{d}</button>)}</div>}
                <div className="panel">
                  <button type="button" className="panel-h" aria-expanded={briefOn} onClick={() => setBriefOn(!briefOn)} style={{ width: "100%", background: "transparent", border: 0, font: "inherit", textAlign: "left" }}>
                    <span className="row" style={{ gap: 8 }}><b>Professional brief</b><span className="tag syn">AI generated</span></span><span className="small">{briefOn ? "▴" : "▾"}</span></button>
                  {briefOn && (s.brief
                    ? <div className="pad stack s8">
                        {[["Company context", s.brief.research], ["Talking points", s.brief.talking], ["Discovery questions", s.brief.questions], ["Suggested next step", [s.brief.next]]].filter(([, v]) => (v as string[]).length).map(([k, v]) => (
                          <div key={k as string} className="stack s4" style={{ borderBottom: "1px solid #E4E2DB", paddingBottom: 8 }}><span className="eyebrow">{k as string}</span>{(v as string[]).map((x) => <span className="small" key={x}>{x}</span>)}<span className="tag syn" style={{ alignSelf: "flex-start" }}>Suggestion · AI</span></div>
                        ))}
                      </div>
                    : <div className="pad row between"><span className="small muted">No brief yet. The assistant writes one from this lead’s notes and signals.</span><button type="button" className="btn sm" disabled={pending} onClick={() => fire(prepareCall({ leadId: s.id }))}>Prepare brief</button></div>)}
                </div>
                <div className="panel"><div className="panel-h"><b>Lead history</b><span className="small muted">What has happened with this lead · newest first</span></div>
                  <div className="list">
                    {s.timeline.map((e, i) => <div className="li" key={i} style={{ padding: "10px 16px" }}><span className={e.reply ? "tag lime" : "tag"}>{e.reply ? "Reply" : e.k}</span><span className="grow small"><b>{e.t}</b><br /><span className="muted">{e.s}</span></span><span className="tiny muted">{e.w}</span></div>)}
                    {!s.timeline.length && <div className="li small muted" style={{ padding: "10px 16px" }}>Nothing yet. Calls, emails and notes show here.</div>}
                  </div></div>
              </div>
            )}
          </div>
        </section>

        <section className="fpanel" aria-label="Phone and sales assistance">
          <div className="fpanel-h">
            <button type="button" className="iconbtn" style={{ width: 32, height: 32 }} aria-label={rOpen ? "Collapse phone panel" : "Show phone panel"} aria-expanded={rOpen} onClick={() => setROpen(!rOpen)}>
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d={rOpen ? "M9 6l6 6-6 6" : "M15 6l-6 6 6 6"} stroke="currentColor" strokeWidth="2" fill="none" /></svg></button>
            {rOpen && <span className="row small" style={{ gap: 6 }}>Phone{live?.demo && <span className="tag">Demo</span>}</span>}
          </div>
          {rOpen && (
            <div className="fpanel-b" style={{ padding: 14, display: "flex", flexDirection: "column", gap: 14 }}>
              <div className="dialer">
                <div className="row between"><span className="dial-state">{live ? live.label : s?.canCall ? "Ready" : "Not ready"}</span></div>
                <div className="stack s4"><b className="h2" style={{ color: "#fff" }}>{s?.name ?? "No one selected"}</b>{s?.phone && <span className="small num" style={{ color: "#BDBDB3" }}>{s.phone}</span>}</div>
                <span className="dial-time" aria-label="Call length">{mm}</span>
                {inCall && <div className="dial-ctrls"><button type="button" className="end" onClick={call.end} disabled={live?.state === "starting"}>End call</button></div>}
                <p className="sr-only" role="status" aria-live="polite">{live?.label ?? ""}</p>
                {!inCall && <span className="small" style={{ color: "#BDBDB3" }}>{s?.canCall ? "Ready. Calls show your business number." : s?.callBlocked ?? "Pick a lead to call."}</span>}
                <span className="tiny" style={{ color: "#8A8B82" }}>{s?.recordCalls ? `Calls are recorded. ${s.consentMessage}` : "Calls aren’t recorded."}</span>
                {call.audioEl}
              </div>
              <div className="seg" style={{ alignSelf: "stretch" }}>{([["points", "Talking points"], ["obj", "Objections"], ["co", "Company"]] as const).map(([k, l]) => <button key={k} type="button" className={kTab === k ? "on" : ""} aria-pressed={kTab === k} onClick={() => setKTab(k)} style={{ flex: 1 }}>{l}</button>)}</div>
              {kTab === "points" && <div className="stack s8">{s?.brief?.talking.length ? s.brief.talking.map((t) => <div key={t} className="panel pad-s small"><b>{t}</b></div>) : <div className="panel pad-s small muted">Talking points come from the AI brief. Prepare one for this lead.</div>}</div>}
              {kTab === "obj" && <div className="stack s8">{s?.objections.length ? s.objections.map((o) => <div key={o.q} className="panel pad-s small stack s4"><b>“{o.q}”</b><span>{o.a}</span><span className="tiny muted">Approved answer · playbook</span></div>) : <div className="panel pad-s small muted">No approved objection answers for this lead yet. They come from an approved playbook.</div>}</div>}
              {kTab === "co" && s && <div className="panel pad-s small stack s8"><b>{s.company}</b><span className="muted">{[s.industry, s.staff ? `${s.staff.toLocaleString()} employees` : "", s.city].filter(Boolean).join(" · ")}</span>{s.website && <a href={s.website} target="_blank" rel="noopener noreferrer">{s.website.replace(/^https?:\/\//, "")} ↗</a>}</div>}
            </div>
          )}
        </section>
      </div>
      <AutoFollowUpDialog open={dlg === "afu"} onClose={() => setDlg("")} lead={s && { id: s.id, name: s.name, company: s.company }} presets={p.afu.presets} maxTouches={p.afu.maxTouches} canManage={p.afu.canManage} running={p.afu.running} me={p.me} />
      <TextDialog open={dlg === "text"} onClose={() => setDlg("")} lead={s && { id: s.id, name: s.name, company: s.company }} consent={!!s?.smsConsent} me={p.me} business={p.business} />
      <RemindDialog open={dlg === "rem"} onClose={() => setDlg("")} lead={s && { id: s.id, name: s.name }} />
    </div>
  );
}
