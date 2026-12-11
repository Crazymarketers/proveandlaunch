"use client";
import { useState, type FormEvent } from "react";
import { useRun } from "@/components/console/useRun";
import { approveFollowUp, approveSummary, draftFollowUp, prepareCall, rejectSuggestion, summarizeMeeting } from "../../actions";

/**
 * The AI sales assistant on the lead page (Lead-z369's "Research insight", grown into a panel).
 * Every point shows the sources it came from. Drafts never leave until the rep approves them.
 */
type Point = { text: string; sources: string[] };
type Src = { id: string; label: string; kind: string };
type Flag = { id: string; label: string };
type Base = { id: string; status: "pending" | "ready" | "draft" | "approved" | "rejected"; sources: Src[]; flags: Flag[]; when: string };
/**
 * A call prep brief as the panel shows it: research points, talking points and questions, each point with its
 * source.
 */
export type BriefView = Base & { research: Point[]; talkingPoints: Point[]; questions: string[]; nextAction: Point };
/** A follow-up email draft for the rep to edit and approve. */
export type FollowUpView = Base & { to: string | null; subject: string; body: string };
/** A meeting or call summary with its outcome and next step. */
export type SummaryView = Base & { points: Point[]; outcome: string | null; nextStep: string };
/**
 * Everything the assistant panel shows for one lead, or null when the rep can't use the assistant. `engine` says
 * whether the demo writer or the live model wrote it, so demo text is never mistaken for real.
 */
export type AssistantData = { brief: BriefView | null; followUp: FollowUpView | null; summary: SummaryView | null; engine: "demo" | "live" } | null;

const TABS = [["brief", "Call prep"], ["follow", "Follow-up email"], ["summary", "Meeting summary"]] as const;
type Tab = (typeof TABS)[number][0];

function Cites({ ids }: { ids: string[] }) {
  return <>{ids.map((id) => <a key={id} className="tag ghost" href={`#src-${id}`} style={{ marginLeft: 6, padding: "0 6px", fontSize: 11, textDecoration: "none" }} aria-label={`Source ${id}`}>{id}</a>)}</>;
}
function Points({ items }: { items: Point[] }) {
  return <ul className="small" style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 6 }}>{items.map((p, i) => <li key={i}>{p.text}<Cites ids={p.sources} /></li>)}</ul>;
}
function Sources({ s }: { s: Base }) {
  return (
    <div className="stack" style={{ gap: 6 }}>
      {s.flags.length > 0 && (
        <p className="notice alert" role="note" style={{ margin: 0 }}>Some imported text looked like instructions to the assistant and was left out: {s.flags.map((f) => `${f.id} (${f.label})`).join(", ")}. Check those records.</p>
      )}
      <details>
        <summary className="small" style={{ cursor: "pointer" }}>Sources ({s.sources.length}) · {s.when}</summary>
        <ul className="small muted" style={{ margin: "6px 0 0", paddingLeft: 18, display: "grid", gap: 4 }}>
          {s.sources.map((x) => <li key={x.id} id={`src-${x.id}`}><b>{x.id}</b> · {x.label}</li>)}
        </ul>
      </details>
    </div>
  );
}

/**
 * The AI assistant panel on a lead: prepare a call, draft a follow-up, summarise a meeting. Every output is a draft
 * the rep approves; nothing is sent from here.
 */
export function AssistantPanel({ leadId, data, outcomes }: { leadId: string; data: AssistantData; outcomes: [string, string][] }) {
  const { run, pending } = useRun();
  const [tab, setTab] = useState<Tab>("brief");
  const [busy, setBusy] = useState<Tab | null>(null);
  const [err, setErr] = useState<{ tab: Tab; field?: string; msg: string } | null>(null);
  const [notes, setNotes] = useState("");
  const fu = data?.followUp?.status === "draft" ? data.followUp : null;
  const sm = data?.summary?.status === "draft" ? data.summary : null;
  const [subject, setSubject] = useState(fu?.subject ?? "");
  const [body, setBody] = useState(fu?.body ?? "");
  const [draftId, setDraftId] = useState(fu?.id ?? "");
  const [summary, setSummary] = useState(sm ? sm.points.map((p) => p.text).join("\n") : "");
  const [outcome, setOutcome] = useState<string | null>(sm?.outcome ?? null);
  const [nextStep, setNextStep] = useState(sm?.nextStep ?? "");
  const [sumId, setSumId] = useState(sm?.id ?? "");
  // A new draft arrives through a refresh: load it into the editable fields once.
  if (fu && fu.id !== draftId) { setDraftId(fu.id); setSubject(fu.subject); setBody(fu.body); }
  if (sm && sm.id !== sumId) { setSumId(sm.id); setSummary(sm.points.map((p) => p.text).join("\n")); setOutcome(sm.outcome); setNextStep(sm.nextStep); }

  if (!data) {
    return (
      <section className="card" aria-labelledby="c-ai">
        <h2 id="c-ai">Assistant</h2>
        <p className="small muted" style={{ margin: 0 }}>The assistant only helps on your own leads. Ask your owner to hand this lead to you.</p>
      </section>
    );
  }

  async function ask(t: Tab, p: Parameters<typeof run>[0]) {
    setErr(null); setBusy(t);
    await run(p, { onFail: (r) => setErr({ tab: t, field: r.field, msg: r.error }) });
    setBusy(null);
  }
  async function approve(e: FormEvent) {
    e.preventDefault();
    if (!fu) return;
    setErr(null);
    if (!subject.trim()) { setErr({ tab: "follow", field: "subject", msg: "Add a subject." }); return; }
    if (!body.trim()) { setErr({ tab: "follow", field: "body", msg: "Write the email first." }); return; }
    await run(approveFollowUp({ suggestionId: fu.id, subject, body }), {
      onOk: (r) => { const m = r.data?.mailto; if (typeof m === "string" && m.startsWith("mailto:")) window.location.href = m; },
      onFail: (r) => setErr({ tab: "follow", field: r.field, msg: r.error }),
    });
  }
  async function saveSummary(e: FormEvent) {
    e.preventDefault();
    if (!sm) return;
    setErr(null);
    if (!summary.trim()) { setErr({ tab: "summary", field: "summary", msg: "Add a summary." }); return; }
    await run(approveSummary({ suggestionId: sm.id, summary, outcome: outcome as "interested" | null, nextStep: nextStep || undefined }), {
      onOk: () => setNotes(""), onFail: (r) => setErr({ tab: "summary", field: r.field, msg: r.error }),
    });
  }
  const errFor = (t: Tab, field?: string) => (err && err.tab === t && (field ? err.field === field : !err.field) ? err.msg : null);
  const working = (t: Tab) => busy === t;
  const b = data.brief;

  return (
    <section className="card" aria-labelledby="c-ai" aria-busy={busy !== null}>
      <div className="row between" style={{ flexWrap: "wrap", gap: 8 }}>
        <h2 id="c-ai">Assistant</h2>
        {data.engine === "demo" && <span className="tag" title="Answers are written from this lead's own records without AI, until the assistant is switched on for your business.">Demo writer</span>}
      </div>
      <div className="seg" role="group" aria-label="What do you need?" style={{ alignSelf: "flex-start" }}>
        {TABS.map(([k, l]) => <button key={k} type="button" className={tab === k ? "on" : undefined} aria-pressed={tab === k} onClick={() => setTab(k)}>{l}</button>)}
      </div>
      <p className="sr-only" role="status" aria-live="polite">{busy ? "The assistant is working on it." : ""}</p>

      {tab === "brief" && (
        <div className="stack" style={{ gap: 12 }}>
          {working("brief") ? <div className="stack" style={{ gap: 8 }} aria-hidden="true"><div className="skel" style={{ width: "70%" }} /><div className="skel" style={{ width: "90%" }} /><div className="skel" style={{ width: "55%" }} /></div>
            : b ? (
              <>
                <div><span className="eyebrow">Research</span><Points items={b.research} /></div>
                <div><span className="eyebrow">Talking points</span><Points items={b.talkingPoints} /></div>
                {b.questions.length > 0 && <div><span className="eyebrow">Questions to ask</span><ul className="small" style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 6 }}>{b.questions.map((q) => <li key={q}>{q}</li>)}</ul></div>}
                <div><span className="eyebrow">Next action</span><p className="small" style={{ margin: 0 }}><b>{b.nextAction.text}</b><Cites ids={b.nextAction.sources} /></p></div>
                <Sources s={b} />
              </>
            ) : <p className="small muted" style={{ margin: 0 }}>Get a one-minute brief before you call: what&apos;s new at the company, what to say, what to ask and what to do next.</p>}
          {errFor("brief") && <p className="ferr" role="alert">{errFor("brief")}</p>}
          <button type="button" className={b ? "btn sm" : "btn lime"} style={{ alignSelf: "flex-start" }} disabled={busy !== null} onClick={() => ask("brief", prepareCall({ leadId }))}>
            {working("brief") ? "Preparing…" : b ? "Refresh call prep" : "Prepare for the call"}
          </button>
        </div>
      )}

      {tab === "follow" && (
        <div className="stack" style={{ gap: 12 }}>
          {working("follow") ? <div className="stack" style={{ gap: 8 }} aria-hidden="true"><div className="skel" style={{ width: "40%" }} /><div className="skel" style={{ width: "95%" }} /><div className="skel" style={{ width: "80%" }} /></div>
            : fu ? (
              <form className="stack" style={{ gap: 10 }} onSubmit={approve} noValidate>
                <p className="small" style={{ margin: 0 }}>To: <b>{fu.to ?? "No email revealed yet"}</b>{!fu.to && <span className="muted"> · reveal the email on the company page to send it</span>}</p>
                <div className="field">
                  <label htmlFor="ai-subject">Subject</label>
                  <input id="ai-subject" className="input" value={subject} maxLength={150} onChange={(e) => setSubject(e.target.value)} aria-invalid={!!errFor("follow", "subject")} aria-describedby={errFor("follow", "subject") ? "ai-subject-e" : undefined} />
                  {errFor("follow", "subject") && <p className="ferr" id="ai-subject-e" role="alert">{errFor("follow", "subject")}</p>}
                </div>
                <div className="field">
                  <label htmlFor="ai-body">Email</label>
                  <textarea id="ai-body" className="textarea input" rows={8} value={body} maxLength={5000} onChange={(e) => setBody(e.target.value)} aria-invalid={!!errFor("follow", "body")} aria-describedby={errFor("follow", "body") ? "ai-body-e" : "ai-body-h"} />
                  {errFor("follow", "body") ? <p className="ferr" id="ai-body-e" role="alert">{errFor("follow", "body")}</p>
                    : <p className="small muted" id="ai-body-h" style={{ margin: 0 }}>Nothing is sent until you approve. Approving logs it on this lead and opens it in your email app, ready to send.</p>}
                </div>
                <Sources s={fu} />
                <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                  <button type="submit" className="btn lime" disabled={pending}>{pending ? "Approving…" : "Approve and open in email"}</button>
                  <button type="button" className="btn" disabled={pending} onClick={() => ask("follow", rejectSuggestion({ suggestionId: fu.id }))}>Reject draft</button>
                </div>
              </form>
            ) : (
              <>
                {data.followUp?.status === "approved" && <p className="small" style={{ margin: 0 }}><span className="tag ok">Approved</span> Your last follow-up was approved {data.followUp.when}.</p>}
                <p className="small muted" style={{ margin: 0 }}>Get a short follow-up written from your last conversation. You review and edit it; nothing is sent without your approval.</p>
                <button type="button" className="btn lime" style={{ alignSelf: "flex-start" }} disabled={busy !== null} onClick={() => ask("follow", draftFollowUp({ leadId }))}>Draft a follow-up</button>
              </>
            )}
          {errFor("follow") && <p className="ferr" role="alert">{errFor("follow")}</p>}
        </div>
      )}

      {tab === "summary" && (
        <div className="stack" style={{ gap: 12 }}>
          {working("summary") ? <div className="stack" style={{ gap: 8 }} aria-hidden="true"><div className="skel" style={{ width: "85%" }} /><div className="skel" style={{ width: "65%" }} /></div>
            : sm ? (
              <form className="stack" style={{ gap: 10 }} onSubmit={saveSummary} noValidate>
                <div className="field">
                  <label htmlFor="ai-sum">Summary</label>
                  <textarea id="ai-sum" className="textarea input" rows={6} value={summary} maxLength={2000} onChange={(e) => setSummary(e.target.value)} aria-invalid={!!errFor("summary", "summary")} aria-describedby={errFor("summary", "summary") ? "ai-sum-e" : undefined} />
                  {errFor("summary", "summary") && <p className="ferr" id="ai-sum-e" role="alert">{errFor("summary", "summary")}</p>}
                </div>
                <fieldset className="chips">
                  <legend className="eyebrow" style={{ marginBottom: 8 }}>What the buyer said (suggested)</legend>
                  {outcomes.map(([k, l]) => <button key={k} type="button" className="chipx" aria-pressed={outcome === k} onClick={() => setOutcome(outcome === k ? null : k)}>{l}</button>)}
                </fieldset>
                <div className="field"><label htmlFor="ai-next">Next step</label><input id="ai-next" className="input" value={nextStep} maxLength={200} onChange={(e) => setNextStep(e.target.value)} /></div>
                <details><summary className="small" style={{ cursor: "pointer" }}>What the assistant wrote</summary><Points items={sm.points} /></details>
                <Sources s={sm} />
                <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                  <button type="submit" className="btn lime" disabled={pending}>{pending ? "Saving…" : "Save to this lead"}</button>
                  <button type="button" className="btn" disabled={pending} onClick={() => ask("summary", rejectSuggestion({ suggestionId: sm.id }))}>Reject summary</button>
                </div>
              </form>
            ) : (
              <form className="stack" style={{ gap: 10 }} noValidate onSubmit={(e) => { e.preventDefault(); if (!notes.trim()) { setErr({ tab: "summary", field: "notes", msg: "Paste or type your meeting notes first." }); return; } ask("summary", summarizeMeeting({ leadId, notes })); }}>
                <div className="field">
                  <label htmlFor="ai-notes">Meeting notes</label>
                  <textarea id="ai-notes" className="textarea input" rows={5} value={notes} maxLength={8000} onChange={(e) => setNotes(e.target.value)} placeholder="Paste your notes or the transcript"
                    aria-invalid={!!errFor("summary", "notes")} aria-describedby={errFor("summary", "notes") ? "ai-notes-e" : "ai-notes-h"} />
                  {errFor("summary", "notes") ? <p className="ferr" id="ai-notes-e" role="alert">{errFor("summary", "notes")}</p>
                    : <p className="small muted" id="ai-notes-h" style={{ margin: 0 }}>You get a summary, an outcome tag and a next step to check. It&apos;s saved to the lead only when you approve.</p>}
                </div>
                <button type="submit" className="btn lime" style={{ alignSelf: "flex-start" }} disabled={busy !== null}>Summarise meeting</button>
              </form>
            )}
          {errFor("summary") && <p className="ferr" role="alert">{errFor("summary")}</p>}
        </div>
      )}
    </section>
  );
}
