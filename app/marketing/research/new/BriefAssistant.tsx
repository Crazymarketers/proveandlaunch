/**
 * The smart brief, on the wizard's first step. First, one box: the business types its website address or its name, and
 * we research the web and fill in the whole brief (what it is about, audience, industries, company sizes, locations,
 * job titles...), then every step of the wizard, straight away. Or, the business says what it does (typed, or answering our questions out
 * loud), gives its website, audience and files, and gets a suggestion for everything the test needs, each marked
 * Suggested with where it came from. Owners, marketing leads and members keep or change each one, then "Use these
 * answers" fills every step of the wizard. Nothing runs until they go through the steps as usual.
 */
"use client";
import { useEffect, useRef, useState } from "react";
import type { BriefView } from "@/products/prove/research";
import { answerBriefAction, answerBriefAloudAction, autofillBriefAction, briefAction, briefPrefillAction, setBriefFieldAction, startBriefAction, suggestBriefAction, updateBriefAction } from "../actions";
import { MediaFiles, fileProblem, usable, type FileRef } from "./MediaFiles";
import { choicesOf, isList, showValue, editValue } from "./brief-fill";
import { uploadMedia } from "../upload-media";

type Prefill = { brief: string; audience: { description: string; industries: string[]; companySizes: string[]; locations: string[]; jobTitles: string[] }; inputs: Record<string, unknown> };
type Props = {
  modelType: "ad_test" | "idea_test" | "reaction" | "market";
  /** Fill the wizard with the brief's answers; `files` are the brief's files, for the tests that take them. */
  onUse: (p: Prefill, files: FileRef[]) => void;
  /** The brief recommends another test. */
  onPickTest: (modelType: Props["modelType"]) => void;
  /** Files can be looked at and listened to on this site; when not, the file picker isn't offered. */
  media?: boolean;
  /** The wizard's one brief: suggestions read it, and a website read without AI research fills it. */
  brief: string; setBrief: (s: string) => void;
  /** The brief field itself, shown right under the website box (one brief, not two). */
  children?: React.ReactNode;
};

const MAX_RECORDING_MS = 115_000;
/** The first recording type this browser can make that we accept. */
const recordingType = () => ["audio/mp4", "audio/ogg;codecs=opus", "audio/webm;codecs=opus", "audio/webm"].find((t) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(t));

/**
 * The brief helper: fill the brief from a website or name, or by answering spoken questions. Every suggestion shows
 * its source and the person chooses what to keep.
 */
export function BriefAssistant({ modelType, onUse, onPickTest, media = true, brief, setBrief, children }: Props) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState({ description: "", url: "", audience: "" });
  const [files, setFiles] = useState<FileRef[]>([]);
  const [b, setB] = useState<BriefView | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [target, setTarget] = useState("");
  const [filling, setFilling] = useState(false);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  // Follow the brief while suggestions or spoken answers are being worked on (every 4 s, up to 5 minutes).
  const working = b && (b.status === "suggesting" || b.turns.some((t) => t.status === "pending"));
  useEffect(() => {
    if (!b || !working) return;
    let n = 0;
    const t = setInterval(async () => {
      if (++n > 75) { clearInterval(t); setErr("This is taking longer than usual. Leave this page open, or come back to it in a few minutes."); return; }
      const r = await briefAction(b.id).catch(() => null);
      if (r?.ok && live.current) setB(r.data);
    }, 4000);
    return () => clearInterval(t);
  }, [b?.id, working]); // eslint-disable-line react-hooks/exhaustive-deps

  // The website box at the top is the brief's website too (when it holds an address, not a name).
  const site = () => { const t = target.trim(); return /^\S+\.\S+$/.test(t) ? (/^https?:\/\//i.test(t) ? t : `https://${t}`) : null; };
  const basics = () => ({ description: brief, url: site(), audience: text.audience.trim() || null, media: usable(files) });

  async function suggest() {
    setErr(null); setNote(null);
    if (brief.trim().length < 10) { setErr("Write a little more in the brief first (at least 10 characters)."); return; }
    const fp = fileProblem(files); if (fp) { setErr(fp); return; }
    setBusy(true);
    try {
      let id = b?.id;
      if (!id) {
        const s = await startBriefAction(basics());
        if (!s.ok) { setErr(s.error); return; }
        id = s.data.briefId;
      } else {
        const u = await updateBriefAction(id, basics());
        if (!u.ok) { setErr(u.error); return; }
      }
      const g = await suggestBriefAction(id);
      if (!g.ok) setErr(g.error);
      const v = await briefAction(id);
      if (v.ok) setB(v.data);
    } catch { setErr("That didn’t go through. Try again."); } finally { setBusy(false); }
  }

  async function field(f: string, input: { value?: unknown; keepSuggestion?: boolean }) {
    if (!b) return false;
    const r = await setBriefFieldAction(b.id, { field: f, ...input }).catch(() => null);
    if (!r?.ok) { setErr(r?.error ?? "That didn’t save. Try again."); return false; }
    setB(r.data); setErr(null);
    return true;
  }

  async function use() {
    if (!b) return;
    setBusy(true); setErr(null);
    const r = await briefPrefillAction(b.id, modelType).catch(() => null);
    setBusy(false);
    if (!r?.ok) { setErr(r?.error ?? "That didn’t go through. Try again."); return; }
    onUse(r.data as Prefill, files);
    setNote("Done: every step is filled in from your brief. Check each one as you go; you can still change anything.");
  }

  /** Website or business name → the whole brief, researched on the web, then every step of the wizard filled in. */
  async function autofill() {
    setErr(null); setNote(null);
    if (target.trim().length < 2) { setErr("Type your website address or your business name."); return; }
    setFilling(true);
    try {
      const r = await autofillBriefAction({ target });
      if (!r.ok) {
        // AI research isn't set up: say so plainly, and use what the website itself says as the starting brief.
        if ("field" in r && r.field === "ai_off") { if ("draft" in r && r.draft) setBrief(String(r.draft)); setNote(r.error); return; }
        setErr(r.error); return;
      }
      if (!live.current) return;
      setB(r.data);
      setText({ description: r.data.description, url: r.data.url ?? "", audience: r.data.audience ?? "" });
      setBrief(r.data.description);
      const p = await briefPrefillAction(r.data.id, modelType);
      if (!p.ok) { setErr(p.error); return; }
      onUse(p.data as Prefill, []);
      setNote("Done: we filled in every step from what we found. Check each one as you go; you can change anything before you run.");
    } catch { setErr("That didn’t go through. Try again."); } finally { setFilling(false); }
  }

  const recommended = b?.fields.find((x) => x.field === "recommended_test");
  const recValue = (recommended?.kept?.value ?? recommended?.suggested?.value) as Props["modelType"] | undefined;
  const start = (
    <section className="panel pad stack s12" aria-labelledby="af-h" aria-busy={filling}>
      <h3 id="af-h" className="h3">Start with your website or business name</h3>
      <div className="row" style={{ alignItems: "flex-end" }}>
        <div className="field grow" style={{ flex: 1, minWidth: 220 }}>
          <label htmlFor="af-target">Website or business name</label>
          <input id="af-target" className="input" placeholder="acme.com or Acme Dental" maxLength={300} autoComplete="url" spellCheck={false} value={target} disabled={filling}
            onChange={(e) => setTarget(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void autofill(); } }} aria-describedby="af-help" />
          <span className="help" id="af-help">We research it on the web and fill in the whole brief: what it’s about, the audience, industry, company size, location and job titles. You can change anything before you run.</span>
        </div>
        <button type="button" className="btn" onClick={() => void autofill()} disabled={filling}>{filling ? "Researching…" : b && b.status === "ready" ? "Fill in again" : "Fill in my brief"}</button>
      </div>
      {filling && <p className="small muted" role="status">Researching {target.trim()} on the web. This usually takes under a minute.</p>}
      {!open && err && <p className="ferr" role="alert">{err}</p>}
      {!open && note && <p className="small" role="status">{note}</p>}
      {!open && b && <Suggestions b={b} modelType={modelType} recValue={recValue} busy={busy} save={field} use={() => void use()} onPickTest={onPickTest} />}
    </section>
  );
  // Suggestions need the media service (see suggestBrief); `media` says whether it is set up on this site.
  const more = !open && media && <div className="row"><span className="sp" /><button type="button" className="btn ghost sm" onClick={() => { setErr(null); setOpen(true); }}>Get suggestions for every step from my brief</button></div>;
  if (!open) return <>{start}{children}{more}</>;

  return (
    <>
    {start}
    {children}
    <section className="panel pad stack s16" aria-labelledby="brief-h" aria-busy={busy || !!working}>
      <div className="row"><h3 id="brief-h" className="h3 grow" style={{ flex: 1 }}>Suggestions for every step</h3><button type="button" className="btn ghost sm" onClick={() => setOpen(false)}>Hide</button></div>
      <p className="small muted" style={{ margin: 0 }}>We read your brief above{site() ? " and your website" : ""}, then suggest the audience, the test and its questions. You can change anything.</p>
      <div className="field"><label htmlFor="sb-aud">Who you sell to<span className="muted"> (optional)</span></label>
        <input id="sb-aud" className="input" maxLength={1000} value={text.audience} onChange={(e) => setText({ ...text, audience: e.target.value })} /></div>
      {media && <MediaFiles id="sb-media" label="Pictures, video or sound" help="Ads, product shots, a demo or a pitch. We look at and listen to them, and the personas use them." kinds={["image", "video", "audio"]} max={5} files={files} update={setFiles} />}
      <div className="row"><span className="sp" /><button type="button" className="btn" onClick={() => void suggest()} disabled={busy || b?.status === "suggesting"}>
        {b?.status === "suggesting" ? "Working on suggestions…" : b?.status === "ready" ? "Suggest again" : "Suggest the rest"}</button></div>
      {err && <p className="ferr" role="alert">{err}</p>}

      {b?.status === "suggesting" && <p className="small muted" role="status">Reading what you told us{b.url ? ", your website" : ""}{b.media.length ? " and your files" : ""}. This usually takes under a minute.</p>}
      {b?.status === "failed" && <p className="ferr" role="alert">We couldn’t make suggestions this time. Try again in a few minutes, or fill in the steps yourself.</p>}
      {b && (b.nextQuestions.length > 0 || b.turns.length > 0) && <Questions brief={b} onAnswered={async () => { const r = await briefAction(b.id); if (r.ok) setB(r.data); }} />}

      {b && <Suggestions b={b} modelType={modelType} recValue={recValue} busy={busy} save={field} use={() => void use()} onPickTest={onPickTest} />}
      {note && <p className="small" role="status">{note}</p>}
    </section>
    </>
  );
}

/** What we found: where it came from, each suggestion to keep or change, and "Use these answers" to fill the wizard again. */
function Suggestions({ b, modelType, recValue, busy, save, use, onPickTest }: {
  b: BriefView; modelType: Props["modelType"]; recValue: Props["modelType"] | undefined; busy: boolean;
  save: (field: string, input: { value?: unknown; keepSuggestion?: boolean }) => Promise<boolean>; use: () => void; onPickTest: Props["onPickTest"];
}) {
  return <>
    {(b.site.read || b.site.message) && <p className="small muted">{b.site.read ? `We read ${b.url ? "the website" : "what we found"}${b.site.title ? ` (“${b.site.title}”)` : ""}.` : ""}{b.site.message ? ` ${b.site.message}` : ""}</p>}
    {b.status === "ready" && <>
      {b.summary && <p>{b.summary}</p>}
      <ul className="list panel" style={{ listStyle: "none", margin: 0, padding: 0 }} aria-label="Suggestions">
        {b.fields.filter((x) => x.suggested || x.kept).map((x) => <Field key={x.field} f={x} save={save} />)}
      </ul>
      {recValue && recValue !== modelType && <p className="small">We suggest the <b>{showValue("recommended_test", recValue)}</b> for this. <button type="button" className="btn ghost sm" onClick={() => onPickTest(recValue)}>Switch to it</button></p>}
      <div className="row"><span className="sp" /><button type="button" className="btn" onClick={use} disabled={busy}>Use these answers</button></div>
    </>}
  </>;
}

/** (Exported for tests.) One suggestion: its value, Suggested or Kept, where it came from, and Keep / Change. */
export function Field({ f, save }: { f: BriefView["fields"][number]; save: (field: string, input: { value?: unknown; keepSuggestion?: boolean }) => Promise<boolean> }) {
  const [editing, setEditing] = useState(false);
  const value = f.kept?.value ?? f.suggested?.value;
  const [draft, setDraft] = useState("");
  const [price, setPrice] = useState({ amount: "", currency: "USD", period: "monthly" });
  const id = `sb-f-${f.field}`;
  const begin = () => {
    if (f.field === "price") { const p = (value ?? {}) as { amount?: number; currency?: string; period?: string }; setPrice({ amount: p.amount ? String(p.amount) : "", currency: p.currency ?? "USD", period: p.period ?? "monthly" }); }
    else setDraft(isList(f.field) ? showValue(f.field, value).replace(/ · /g, "\n") : String(value ?? ""));
    setEditing(true);
  };
  const submit = async () => {
    const v = f.field === "price" ? { amount: Number(price.amount), currency: price.currency.trim().toUpperCase(), period: price.period } : editValue(f.field, draft);
    if (await save(f.field, { value: v })) setEditing(false);
  };
  const choices = choicesOf(f.field);
  return (
    <li className="li" style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}>
      <div className="row">
        <span className="grow" style={{ flex: 1, minWidth: 180 }}><small className="muted">{f.label}</small><b style={{ overflowWrap: "anywhere" }}>{showValue(f.field, value)}</b></span>
        {f.kept ? <span className="tag ok">{f.kept.edited ? "Changed by you" : "Kept"}</span> : <span className="tag syn">Suggested</span>}
        {!f.kept && f.suggested && <button type="button" className="btn ghost sm" onClick={() => void save(f.field, { keepSuggestion: true })}>Keep<span className="sr-only"> {f.label}</span></button>}
        {!editing && <button type="button" className="btn ghost sm" onClick={begin}>Change<span className="sr-only"> {f.label}</span></button>}
        {f.kept && f.suggested && !editing && <button type="button" className="btn ghost sm" onClick={() => void save(f.field, { value: null })}>Use suggestion<span className="sr-only"> for {f.label}</span></button>}
      </div>
      {f.suggested && !f.kept?.edited && <span className="small muted">From: {f.sourceLabels.join(", ")}{f.suggested.confidence === "low" ? " · a rough guess, check it" : ""}{f.suggested.why ? ` · ${f.suggested.why}` : ""}</span>}
      {editing && <div className="row" style={{ alignItems: "flex-end" }}>
        {f.field === "price" ? <>
          <div className="field"><label htmlFor={`${id}-a`}>Amount</label><input id={`${id}-a`} className="input num" inputMode="decimal" style={{ maxWidth: 120 }} value={price.amount} onChange={(e) => setPrice({ ...price, amount: e.target.value })} /></div>
          <div className="field"><label htmlFor={`${id}-c`}>Currency</label><input id={`${id}-c`} className="input" maxLength={3} style={{ maxWidth: 80 }} value={price.currency} onChange={(e) => setPrice({ ...price, currency: e.target.value.toUpperCase() })} /></div>
          <div className="field"><label htmlFor={`${id}-p`}>Charged</label><select id={`${id}-p`} className="input" value={price.period} onChange={(e) => setPrice({ ...price, period: e.target.value })}><option value="monthly">Monthly</option><option value="yearly">Yearly</option><option value="one_time">Once</option></select></div>
        </> : choices ? <div className="field grow" style={{ flex: 1 }}><label htmlFor={id}>{f.label}</label><select id={id} className="input" value={draft} onChange={(e) => setDraft(e.target.value)}>{choices.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
          : <div className="field grow" style={{ flex: 1, minWidth: 200 }}><label htmlFor={id}>{f.label}</label>
            {isList(f.field) ? <textarea id={id} className="input" rows={3} value={draft} onChange={(e) => setDraft(e.target.value)} aria-describedby={`${id}-h`} />
              : <input id={id} className="input" type={f.field === "focus_group_size" ? "number" : "text"} value={draft} onChange={(e) => setDraft(e.target.value)} aria-describedby={`${id}-h`} />}
            {isList(f.field) && <span className="help" id={`${id}-h`}>{f.field === "questions" ? "One per line." : "One per line, or separate with commas."}</span>}</div>}
        <button type="button" className="btn" onClick={() => void submit()}>Save</button>
        <button type="button" className="btn ghost" onClick={() => setEditing(false)}>Cancel</button>
      </div>}
    </li>
  );
}

/** Our follow-up questions, answered by typing or out loud, and the answers so far. */
function Questions({ brief, onAnswered }: { brief: BriefView; onAnswered: () => Promise<void> }) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [rec, setRec] = useState<{ q: string; r: MediaRecorder; stop: number } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  // Leaving the step while recording turns the microphone off and drops the recording: nobody pressed Stop to send it.
  const mic = useRef<{ r: MediaRecorder; stream: MediaStream } | null>(null);
  useEffect(() => () => {
    if (!mic.current) return;
    mic.current.r.onstop = null;
    mic.current.stream.getTracks().forEach((t) => t.stop());
  }, []);
  const asked = new Set(brief.turns.map((t) => t.question));
  const open = brief.nextQuestions.filter((q) => !asked.has(q));

  async function type(q: string) {
    const r = await answerBriefAction(brief.id, { question: q, answer: answers[q] ?? "" }).catch(() => null);
    if (!r?.ok) { setMsg(r?.error ?? "That didn’t save. Try again."); return; }
    setMsg(null); await onAnswered();
  }
  async function record(q: string) {
    const mime = recordingType();
    if (!mime || !navigator.mediaDevices?.getUserMedia) { setMsg("This browser can’t record here. Type your answer instead."); return; }
    let stream: MediaStream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch { setMsg("We couldn’t use your microphone. Allow it in your browser, or type your answer."); return; }
    const chunks: Blob[] = [];
    const r = new MediaRecorder(stream, { mimeType: mime });
    r.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    r.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      mic.current = null;
      setRec(null); setMsg("Sending your answer…");
      const up = await uploadMedia(new Blob(chunks, { type: mime.split(";")[0] }), "audio", { purpose: "voice" });
      if (!up.ok) { setMsg(up.error); return; }
      const a = await answerBriefAloudAction(brief.id, { question: q, assetId: up.assetId }).catch(() => null);
      setMsg(a?.ok ? "Got it. We’re writing out your answer." : a?.error ?? "That didn’t save. Try again.");
      await onAnswered();
    };
    r.start();
    mic.current = { r, stream };
    setRec({ q, r, stop: window.setTimeout(() => r.state === "recording" && r.stop(), MAX_RECORDING_MS) });
    setMsg("Recording. Press Stop when you’re done (up to 2 minutes).");
  }
  const stop = () => { if (rec) { clearTimeout(rec.stop); rec.r.stop(); } };

  return (
    <div className="stack s12">
      <h4 className="small"><b>A few questions to sharpen the suggestions</b></h4>
      {brief.turns.map((t) => (
        <div key={t.n} className="small"><b>{t.question}</b><br />
          {t.status === "pending" ? <span className="muted">Writing out your answer…</span> : t.status === "refused" ? <span className="ferr">{t.refusal ?? "We couldn’t hear that one. Try again or type it."}</span> : <span>{t.answer}</span>}</div>))}
      {open.map((q, n) => (
        <div key={q} className="field">
          <label htmlFor={`sb-q-${n}`}>{q}</label>
          <div className="row">
            <input id={`sb-q-${n}`} className="input grow" style={{ flex: 1, minWidth: 180 }} maxLength={2000} value={answers[q] ?? ""} onChange={(e) => setAnswers({ ...answers, [q]: e.target.value })} disabled={!!rec} />
            <button type="button" className="btn" onClick={() => void type(q)} disabled={!!rec || !(answers[q] ?? "").trim()}>Answer</button>
            {rec?.q === q ? <button type="button" className="btn lime" onClick={stop}>Stop</button>
              : <button type="button" className="btn ghost" onClick={() => void record(q)} disabled={!!rec}>Answer out loud</button>}
          </div>
        </div>))}
      {msg && <p className="small" role="status">{msg}</p>}
      {brief.turns.length > 0 && open.length === 0 && brief.status !== "suggesting" && <p className="small muted">Press “Suggest again” to use your answers.</p>}
    </div>
  );
}
