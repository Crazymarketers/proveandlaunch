"use client";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { useRun } from "@/components/console/useRun";
import { useCallDock } from "@/components/sales/CallDock";
import { approveCallSummary, callTranscript, rejectSuggestion, sendText } from "../../actions";
import { callLead } from "../../phone-actions";

/**
 * Calls and texts on the lead page, the same whichever phone service carries them: click-to-call, past calls with their
 * recording and transcript, the assistant's call summary with a suggested outcome for the rep to confirm, and texts.
 */
type Point = { text: string; sources: string[] };
/** A call's AI summary, waiting for the rep or approved. */
export type CallSummaryView = { id: string; status: "pending" | "draft" | "approved" | "rejected" | "ready"; points: Point[]; outcome: string | null; nextStep: string; when: string } | null;
/**
 * What the call panel needs for one lead: how the rep can call, whether calling or texting is blocked and why
 * (already decided on the server), and the masked phone number.
 */
export type CallData = {
  via: "browser" | "own_line"; canCall: boolean; canText: boolean; blocked: string | null; textBlocked: string | null; phoneMasked: string | null; recordCalls: boolean; consentMessage: string; optOutLine: string;
  calls: { id: string; when: string; label: string; length: string; recorded: boolean; consent: boolean; recording: string; transcript: boolean; mine: boolean }[];
  texts: { id: string; direction: "outbound" | "inbound"; body: string; status: string; when: string }[];
} | null;

const segments = (s: string) => { const n = [...s].length; const gsm = /^[\x20-\x7e\n\r£¥èéùìòÇØøÅå€]*$/.test(s); const [a, b] = gsm ? [160, 153] : [70, 67]; return n <= a ? 1 : Math.ceil(n / b); };

/**
 * The call and text panel on a lead: call from the browser or the rep's own line, text, see the transcript and
 * approve the call summary.
 */
export function CallPanel({ leadId, name, data, summary, outcomes }: { leadId: string; name: string; data: CallData; summary: CallSummaryView; outcomes: [string, string][] }) {
  const router = useRouter();
  const { run, fire, pending } = useRun();
  const { start, dock, busy } = useCallDock();
  const [tab, setTab] = useState<"calls" | "texts">("calls");
  const [body, setBody] = useState("");
  const [err, setErr] = useState<{ where: string; field?: string; msg: string } | null>(null);
  const [transcripts, setTranscripts] = useState<Record<string, string>>({});
  const sm = summary?.status === "draft" ? summary : null;
  const [sumId, setSumId] = useState(sm?.id ?? "");
  const [sumText, setSumText] = useState(sm ? sm.points.map((p) => p.text).join("\n") : "");
  const [outcome, setOutcome] = useState<string | null>(sm?.outcome ?? null);
  const [nextStep, setNextStep] = useState(sm?.nextStep ?? "");
  if (sm && sm.id !== sumId) { setSumId(sm.id); setSumText(sm.points.map((p) => p.text).join("\n")); setOutcome(sm.outcome); setNextStep(sm.nextStep); }

  if (!data) {
    return (
      <section className="card" aria-labelledby="c-call">
        <h2 id="c-call">Calls and texts</h2>
        <p className="ferr" role="alert" style={{ margin: 0 }}>We couldn’t load calls and texts. Nothing was changed.</p>
        <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start" }} onClick={() => router.refresh()}>Try again</button>
      </section>
    );
  }

  async function text(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    if (!body.trim()) { setErr({ where: "text", field: "body", msg: "Write a message first." }); return; }
    await run(sendText({ leadId, body }), { onOk: () => setBody(""), onFail: (r) => setErr({ where: "text", field: r.field === "body" ? "body" : undefined, msg: r.error }) });
  }
  async function confirm(e: FormEvent) {
    e.preventDefault();
    if (!sm) return;
    setErr(null);
    if (!sumText.trim()) { setErr({ where: "sum", field: "summary", msg: "Add a summary." }); return; }
    await run(approveCallSummary({ suggestionId: sm.id, summary: sumText, outcome: outcome as "interested" | null, nextStep: nextStep || undefined }),
      { onFail: (r) => setErr({ where: "sum", field: r.field, msg: r.error }) });
  }
  async function showTranscript(id: string) {
    if (transcripts[id]) { setTranscripts((t) => Object.fromEntries(Object.entries(t).filter(([k]) => k !== id))); return; }
    const r = await callTranscript({ callId: id }).catch(() => ({ ok: false as const, error: "We couldn’t load the transcript. Try again." }));
    if (!r.ok) { setErr({ where: "calls", msg: r.error }); return; }
    setTranscripts((t) => ({ ...t, [id]: String((r.data as { text?: string })?.text ?? "") }));
  }
  const errFor = (where: string, field?: string) => (err && err.where === where && (field ? err.field === field : !err.field) ? err.msg : null);
  const full = body.trim() ? `${body.trim()}\n\n${data.optOutLine}` : "";

  return (
    <section className="card" aria-labelledby="c-call">
      <div className="row between" style={{ flexWrap: "wrap", gap: 8 }}>
        <h2 id="c-call">Calls and texts</h2>
        {data.phoneMasked && <span className="small muted">{data.phoneMasked}</span>}
      </div>
      <div className="seg" role="group" aria-label="Calls or texts" style={{ alignSelf: "flex-start" }}>
        <button type="button" className={tab === "calls" ? "on" : undefined} aria-pressed={tab === "calls"} onClick={() => setTab("calls")}>Calls</button>
        <button type="button" className={tab === "texts" ? "on" : undefined} aria-pressed={tab === "texts"} onClick={() => setTab("texts")}>Texts</button>
      </div>

      {tab === "calls" && (
        <div className="stack" style={{ gap: 12 }}>
          {data.blocked ? <p className="notice" role="note" style={{ margin: 0 }}>{data.blocked}</p> : (
            <>
              {data.via === "own_line" ? (
                <>
                  <button type="button" className="btn lime" style={{ alignSelf: "flex-start" }} disabled={pending} aria-busy={pending} onClick={() => fire(callLead({ leadId }))}>{pending ? "Calling…" : `Call ${name}`}</button>
                  <p className="small muted" style={{ margin: 0 }}>Your RingCentral phone or app rings first. Pick up and RingCentral dials {name}. {data.recordCalls ? "RingCentral plays its recording announcement, and the recording and transcript show here afterwards." : "Recordings from RingCentral show here once your owner confirms its recording announcement is on."}</p>
                </>
              ) : (
                <>
                  <button type="button" className="btn lime" style={{ alignSelf: "flex-start" }} disabled={busy} onClick={() => start(leadId)}>{busy ? "On a call" : `Call ${name}`}</button>
                  <p className="small muted" style={{ margin: 0 }}>{data.recordCalls ? <>Calls are recorded and transcribed. Before you’re connected, {name} hears: “{data.consentMessage}”</> : "Calls aren’t recorded. Your owner can change this in Company settings."}</p>
                </>
              )}
            </>
          )}
          {dock}

          {summary?.status === "pending" && <p className="small" role="status" style={{ margin: 0 }}><span className="tag">Writing</span> The assistant is summarising your last call. It appears here in a minute.</p>}
          {sm && (
            <form className="stack" style={{ gap: 10 }} onSubmit={confirm} noValidate aria-label="Call summary">
              <span className="eyebrow">Call summary · {sm.when}</span>
              <div className="field">
                <label htmlFor="cs-sum">Summary</label>
                <textarea id="cs-sum" className="textarea input" rows={5} value={sumText} maxLength={2000} onChange={(e) => setSumText(e.target.value)} aria-invalid={!!errFor("sum", "summary")} aria-describedby={errFor("sum", "summary") ? "cs-sum-e" : undefined} />
                {errFor("sum", "summary") && <p className="ferr" id="cs-sum-e" role="alert">{errFor("sum", "summary")}</p>}
              </div>
              <fieldset className="chips">
                <legend className="eyebrow" style={{ marginBottom: 8 }}>Outcome (suggested; confirm or change it)</legend>
                {outcomes.map(([k, l]) => <button key={k} type="button" className="chipx" aria-pressed={outcome === k} onClick={() => setOutcome(outcome === k ? null : k)}>{l}</button>)}
              </fieldset>
              <div className="field"><label htmlFor="cs-next">Next step</label><input id="cs-next" className="input" value={nextStep} maxLength={200} onChange={(e) => setNextStep(e.target.value)} /></div>
              {errFor("sum") && <p className="ferr" role="alert">{errFor("sum")}</p>}
              <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                <button type="submit" className="btn lime" disabled={pending}>{pending ? "Saving…" : "Confirm and save to this lead"}</button>
                <button type="button" className="btn" disabled={pending} onClick={() => run(rejectSuggestion({ suggestionId: sm.id }))}>Discard summary</button>
              </div>
            </form>
          )}

          {data.calls.length ? (
            <ul className="list" aria-label="Calls with this lead">
              {data.calls.map((c) => (
                <li key={c.id} className="li" style={{ flexWrap: "wrap", gap: 8 }}>
                  <span className="small grow"><b>{c.label}</b> <span className="muted">· {c.when}{c.length !== "0:00" ? ` · ${c.length}` : ""}</span></span>
                  {c.recorded && c.consent && <span className="tag ghost" title="The recording disclosure played before the call was joined">Disclosure played</span>}
                  {c.mine && (c.recording === "stored" || c.recording === "provider") && <audio controls preload="none" src={`/api/calls/${c.id}/recording`} aria-label={`Recording of the call on ${c.when}`} style={{ height: 32, maxWidth: "100%" }} />}
                  {c.recording === "pending" && <span className="tag">Saving recording</span>}
                  {c.mine && c.transcript && <button type="button" className="btn ghost sm" aria-expanded={!!transcripts[c.id]} onClick={() => showTranscript(c.id)}>{transcripts[c.id] ? "Hide transcript" : "Transcript"}</button>}
                  {transcripts[c.id] && <p className="small" style={{ margin: 0, flexBasis: "100%", whiteSpace: "pre-wrap" }}>{transcripts[c.id]}</p>}
                </li>
              ))}
            </ul>
          ) : <p className="small muted" style={{ margin: 0 }}>No calls yet. Calls you make here are logged in History automatically.</p>}
          {errFor("calls") && <p className="ferr" role="alert">{errFor("calls")}</p>}
        </div>
      )}

      {tab === "texts" && (
        <div className="stack" style={{ gap: 12 }}>
          {data.texts.length ? (
            <ul className="list" aria-label="Texts with this lead">
              {[...data.texts].reverse().map((t) => (
                <li key={t.id} className="li" style={{ flexDirection: "column", alignItems: t.direction === "outbound" ? "flex-end" : "flex-start", gap: 4 }}>
                  <span className={t.direction === "outbound" ? "tag lime" : "tag"} style={{ whiteSpace: "pre-wrap", textAlign: "left", maxWidth: "100%" }}>{t.body || "(message unavailable)"}</span>
                  <span className="tiny muted">{t.direction === "outbound" ? `Sent · ${t.status}` : "Received"} · {t.when}</span>
                </li>
              ))}
            </ul>
          ) : <p className="small muted" style={{ margin: 0 }}>No texts yet.</p>}
          {data.textBlocked ? <p className="notice" role="note" style={{ margin: 0 }}>{data.textBlocked}</p> : (
            <form className="stack" style={{ gap: 10 }} onSubmit={text} noValidate>
              <div className="field">
                <label htmlFor="sms">Text {name}</label>
                <textarea id="sms" className="textarea input" rows={3} value={body} maxLength={900} onChange={(e) => setBody(e.target.value)}
                  aria-invalid={!!errFor("text", "body")} aria-describedby={errFor("text", "body") ? "sms-e" : "sms-h"} />
                {errFor("text", "body") ? <p className="ferr" id="sms-e" role="alert">{errFor("text", "body")}</p>
                  : <p className="small muted" id="sms-h" style={{ margin: 0 }}>“{data.optOutLine}” is added to every text{full ? ` · ${segments(full)} part${segments(full) === 1 ? "" : "s"}` : ""}. A STOP reply blocks them everywhere.</p>}
              </div>
              {errFor("text") && <p className="ferr" role="alert">{errFor("text")}</p>}
              <button type="submit" className="btn lime" style={{ alignSelf: "flex-start" }} disabled={pending}>{pending ? "Sending…" : "Send text"}</button>
            </form>
          )}
        </div>
      )}
    </section>
  );
}
