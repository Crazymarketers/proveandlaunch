/**
 * New experiment wizard (client): brief, audience, inputs, personas, cost and run. The server validates every step.
 */
"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ResearchModel } from "@/products/prove/research/models";
import type { WorkspaceLimits } from "@/products/prove/research";
import { readBriefAction, saveExperiment } from "../actions";
import { ConsentStep } from "@/components/research/ConsentStep";
import { DISCLAIMER } from "@/products/prove/disclaimer/text";
import { PrepareAndRun, type Phase } from "../../experiments/PrepareAndRun";
import { BriefAssistant } from "./BriefAssistant";
import { fillEmpty, fillFromBrief } from "./brief-fill";
import { Dictation } from "./Dictation";
import { fromSaved, type Saved } from "./start-again";
import { ModelInputs, checkInputs, startingInputs, toInputs, type Inputs } from "./ModelInputs";

const STEPS = ["Brief", "Audience", "Inputs", "Personas", "Cost", "Run"] as const;
type Step = 0 | 1 | 2 | 3 | 4 | 5;
type Form = { brief: string; who: string; industries: string; sizes: string; locations: string; titles: string; inputs: string };
const lines = (s: string) => s.split(/\n|,/).map((x) => x.trim()).filter(Boolean);
/** How long Continue waits for the brief to be read before carrying on without it (the AI model can be slow). */
const READ_WAIT_MS = 30_000;

/** Whether the person still has to accept the AI simulation notice (checked on the server when the page loads). */
export type Consent = { required: boolean; version: number; changed: boolean };

/**
 * The new experiment wizard: choose a model, write the brief, add inputs, accept the AI notice if needed, review the
 * focus group and cost, then run.
 *
 * Steps 1–3 are checked here as the person types (blur) and again on the server when the draft is saved; the draft is
 * saved on leaving Inputs, so nothing is lost if they stop at the review steps. After that the shared research layer
 * takes over (PrepareAndRun). The rail follows along: Personas while building and reviewing, Cost once approved.
 */
export function NewExperiment({ model: start, models, limits, consent, canApprove, start: again }: { model: ResearchModel; models: ResearchModel[]; limits: WorkspaceLimits; consent: Consent; canApprove: boolean;
  /** "Start again with this brief": an earlier experiment's brief, audience and inputs to begin from. */
  start?: Saved }) {
  const [model, setModel] = useState(start);
  const [step, setStep] = useState<Step>(0);
  const fresh = (k: ResearchModel["key"]): Inputs => startingInputs(k, limits);
  const [first] = useState(() => (again ? fromSaved(again, start.key, fresh(start.key), limits.maxPersonas, limits.mediaAnalysis) : null));
  const [f, setF] = useState<Form>({ brief: "", who: "", industries: "", sizes: "", locations: "", titles: "", inputs: "", ...first?.form });
  const [inp, setInp] = useState<Inputs>(() => first?.inputs ?? fresh(start.key));
  const caps = { personas: limits.maxPersonas, rounds: limits.maxRounds, ads: Math.min(20, limits.maxAdsPerTest) };
  const [err, setErr] = useState<Partial<Record<keyof Form | "form", string>>>({});
  const [busy, setBusy] = useState(false);
  const [id, setId] = useState<string | null>(null);
  /** Dictation is on: Continue waits for Stop, and the brief box isn't typed over while words come in. */
  const [listening, setListening] = useState(false);
  /** Continue is reading the brief to fill the next steps. */
  const [reading, setReading] = useState(false);
  /** What Continue filled from the brief, and how (AI or the brief's own words), for the note on Audience and Inputs. */
  const [filled, setFilled] = useState<{ label: string; audience: string[]; inputs: string[] } | null>(null);
  /** The brief (and model) last read, so going back and forward without changing it doesn't read it again. */
  const lastRead = useRef<string | null>(null);
  /**
   * The AI simulation notice. Asked before anything is typed when the page loads without it ("before"), or in place when
   * the server refuses a save with field "consent" part way (the notice changed while they were filling in): "midway".
   * Either way it is accepted right here; nothing navigates, so the brief, audience and uploaded files stay.
   */
  const [needsConsent, setNeedsConsent] = useState<false | "before" | "midway">(consent.required ? "before" : false);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => { setF({ ...f, [k]: v }); setErr({ ...err, [k]: undefined, form: undefined }); if (id) setId(null); };
  const left = Math.max(0, limits.maxExperimentsMonth - limits.usedThisMonth);
  const onPhase = useCallback((p: Phase) => setStep(p === "cost" ? 4 : 3), []);
  /** Uploads finish later: they update the form as it is then. */
  const update = useCallback((fn: (cur: Inputs) => Partial<Inputs>) => setInp((cur) => ({ ...cur, ...fn(cur) })), []);
  // A file added or removed changes what is saved, so the draft is saved again; a file only finishing its check doesn't.
  const toSave = JSON.stringify(toInputs(model.key, inp));
  const saved = useRef(toSave);
  useEffect(() => { if (saved.current !== toSave) { saved.current = toSave; setId(null); } }, [toSave]);

  function check(s: Step): Partial<Record<keyof Form, string>> {
    const e: Partial<Record<keyof Form, string>> = {};
    if (s === 0 && f.brief.trim().length < 20) e.brief = "Describe what you want to find out in at least 20 characters.";
    if (s === 1 && f.who.trim().length < 10) e.who = "Describe who the audience is in at least 10 characters.";
    if (s === 2) { const m = checkInputs(model.key, inp, caps); if (m) e.inputs = m; }
    return e;
  }
  /** Server field names (e.g. "inputs.personaCount") onto this form's fields. */
  const FIELD: Record<string, [keyof Form, Step]> = { brief: ["brief", 0], "audience.description": ["who", 1], "audience.industries": ["industries", 1], "audience.locations": ["locations", 1],
    "audience.jobTitles": ["titles", 1], "audience.companySizes": ["sizes", 1] };

  /** Accepted in place: carry on where they were. Midway, the save they tried is tried again for them. */
  function consentAccepted() {
    const was = needsConsent;
    setNeedsConsent(false); setErr({});
    if (was === "midway") void next();
  }

  /**
   * Continue on the brief step: what the brief says fills the next steps' empty fields (readBriefAction: the research AI
   * model when set up, else the brief's own words). Only when the brief changed since the last read and something is
   * still empty; never blocks: a slow or failed read just continues with the steps as they are.
   */
  async function fillFromWords() {
    const key = `${model.modelType}\n${f.brief.trim()}`;
    const empty = [f.who, f.industries, f.sizes, f.locations, f.titles].some((x) => !x.trim());
    if (lastRead.current === key || !empty) return;
    setReading(true);
    const timeout = new Promise<null>((res) => setTimeout(() => res(null), READ_WAIT_MS));
    const r = await Promise.race([readBriefAction({ brief: f.brief, modelType: model.modelType }).catch(() => null), timeout]);
    setReading(false);
    lastRead.current = key;
    if (!r?.ok) return;
    const m = fillEmpty(r.data.prefill, model.key, f, inp, fresh(model.key), limits.maxPersonas);
    setF((cur) => ({ ...cur, ...m.form, brief: cur.brief }));
    setInp(m.inputs);
    setFilled(m.filled.audience.length || m.filled.inputs.length ? { label: r.data.label, ...m.filled } : null);
  }

  async function next() {
    const e = check(step);
    if (Object.keys(e).length) { setErr(e); return; }
    if (listening) { setErr({ form: "Press Stop to finish speaking, then continue." }); return; }
    if (step === 0) await fillFromWords();
    if (step === 2 && !id) {
      setBusy(true);
      const r = await saveExperiment({
        modelType: model.modelType, brief: f.brief,
        audience: { description: f.who, industries: lines(f.industries), companySizes: lines(f.sizes), locations: lines(f.locations), jobTitles: lines(f.titles) },
        inputs: toInputs(model.key, inp),
      } as Parameters<typeof saveExperiment>[0]).catch(() => ({ ok: false as const, error: "That didn’t go through. Nothing was saved. Try again." }));
      setBusy(false);
      if (!r.ok) {
        const m = "field" in r && r.field ? (r.field.startsWith("inputs") ? (["inputs", 2] as [keyof Form, Step]) : FIELD[r.field]) : undefined;
        if (m) { setStep(m[1]); setErr({ [m[0]]: r.error }); } else { if ("field" in r && r.field === "consent") { setErr({}); setNeedsConsent("midway"); } else setErr({ form: r.error }); }
        return;
      }
      setId(r.data.experimentId);
    }
    setStep((step + 1) as Step);
  }
  const field = (k: keyof Form, label: string, help: string, el: "input" | "textarea" = "input", required = false, readOnly = false) => (
    <div className="field">
      <label htmlFor={`f-${k}`}>{label}{required ? "" : <span className="muted"> (optional)</span>}</label>
      {el === "textarea"
        ? <textarea id={`f-${k}`} className="input" rows={4} value={String(f[k])} readOnly={readOnly} onChange={(e) => set(k, e.target.value as never)} onBlur={() => setErr({ ...err, ...check(step) })}
            aria-invalid={!!err[k]} aria-describedby={`f-${k}-h${err[k] ? ` f-${k}-e` : ""}`} maxLength={k === "brief" ? 4000 : 2000} />
        : <input id={`f-${k}`} className="input" value={String(f[k])} onChange={(e) => set(k, e.target.value as never)} onBlur={() => setErr({ ...err, ...check(step) })}
            aria-invalid={!!err[k]} aria-describedby={`f-${k}-h${err[k] ? ` f-${k}-e` : ""}`} maxLength={1000} autoComplete="off" />}
      <span className="help" id={`f-${k}-h`}>{help}</span>
      {err[k] && <p className="ferr" id={`f-${k}-e`} role="alert">{err[k]}</p>}
    </div>
  );
  return (
    <div className="stack s16">
      <div className="ti-h">
        <div><span className="eyebrow">New experiment · {model.name} model</span><h1>{model.question}</h1><p>{model.description}</p></div>
        <Link className="btn" href="/marketing/research">Back to research</Link>
      </div>
      <div className="onb two">
      {/* On a phone the list scrolls sideways, so it takes focus: otherwise the keyboard can't reach the later steps. */}
      <ol className="steps" aria-label="Steps" tabIndex={0} style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {STEPS.map((l, i) => (
          <li key={l} className={"stp" + (i === step ? " on" : i < step ? " done" : "")} aria-current={i === step ? "step" : undefined}>
            <b aria-hidden="true">{i < step ? "✓" : i + 1}</b>{l}{i < step && <span className="sr-only"> (done)</span>}</li>))}
      </ol>

      <div className="stack s16">
      {needsConsent && <div className="stack s16">
        {needsConsent === "midway" && <p className="small" role="status">Your brief, audience and files are kept. Accept the notice below and we’ll save them and carry on.</p>}
        {needsConsent === "before" && consent.changed && <p className="small" role="status">The notice has changed since you last accepted it. Please read the new version.</p>}
        <ConsentStep version={consent.version} checkbox={DISCLAIMER.checkbox} full={DISCLAIMER.full} onAccepted={consentAccepted}
          title={needsConsent === "before" ? "Before you start" : "One step before we save"} />
      </div>}

      {needsConsent !== "before" && <form className="panel pad stack s16" noValidate onSubmit={(e) => { e.preventDefault(); if (step < 3) void next(); }} aria-busy={busy || reading}>
        {step === 0 && <>
          <h2 className="h2">What do you want to find out?</h2>
          {first && <div className="notice lime" role="status"><span className="grow">We’ve filled this in from your earlier experiment. Check each step, especially the ads, then continue.</span></div>}
          {/* One brief: the website box fills it, and suggestions read it. */}
          <BriefAssistant modelType={model.modelType} media={limits.mediaAnalysis} brief={f.brief} setBrief={(v) => set("brief", v)}
            onPickTest={(t) => { const m = models.find((x) => x.modelType === t); if (m) { setModel(m); setInp(fresh(m.key)); setId(null); } }}
            onUse={(p, files) => { const r = fillFromBrief(p, model.key, inp, files, limits.maxPersonas); setF((cur) => ({ ...cur, ...r.form })); setInp(r.inputs); setErr({}); setId(null); }}>
            {field("brief", "Brief", "What you sell or plan to do, who to and where, and the decision this test should help you make. Type it or speak it. Plain words work best.", "textarea", true, listening)}
            <Dictation value={f.brief} controls="f-brief" onListening={setListening}
              onChange={(v) => { setF((cur) => ({ ...cur, brief: v })); setErr((cur) => ({ ...cur, brief: undefined, form: undefined })); setId(null); }} />
          </BriefAssistant>
          <div className="opts" role="group" aria-label="Research model">{models.map((m) => (
            <button key={m.key} type="button" className={"opt" + (m.key === model.key ? " on" : "")} aria-pressed={m.key === model.key} onClick={() => { if (m.key === model.key) return; /* picking it again must not clear its ads and inputs */ setModel(m); setInp(fresh(m.key)); setId(null); }}><b>{m.name}</b><span className="small muted">{m.question}</span></button>))}</div>
        </>}
        {step === 1 && <>
          <h2 className="h2">Who should react?</h2>
          {filled && filled.audience.length > 0 && <div className="notice lime" role="status"><span className="grow">{filled.label} Filled in from your brief: {filled.audience.join(", ")}.</span></div>}
          {field("who", "Audience", "Who they are, in a sentence, e.g. “Owners and office managers of independent dental clinics”.", "textarea", true)}
          {field("industries", "Industries", "Separate with commas, e.g. Dental clinics, Physiotherapy")}
          {field("sizes", "Company sizes", "e.g. 1-10, 11-50")}
          {field("locations", "Locations", "Countries, states or cities, e.g. Texas, Ontario")}
          {field("titles", "Job titles", "e.g. Practice owner, Office manager")}
        </>}
        {step === 2 && <>
          <h2 className="h2">{model.key === "ad" ? "Which ads should they judge?" : model.key === "idea" ? "How will it be sold?" : model.key === "reaction" ? "Who hears it, and where?" : "Which markets, for what?"}</h2>
          {filled && filled.inputs.length > 0 && <div className="notice lime" role="status"><span className="grow">{filled.label} Filled in from your brief: {filled.inputs.join(", ")}.</span></div>}
          <ModelInputs model={model} i={inp} caps={caps} media={limits.mediaAnalysis} update={update} set={(p) => { setInp((cur) => ({ ...cur, ...p })); setErr({ ...err, inputs: undefined, form: undefined }); if (id) setId(null); }} />
          {err.inputs && <p className="ferr" role="alert">{err.inputs}</p>}
        </>}
        {step >= 3 && id && <PrepareAndRun id={id} status="draft" canApprove={canApprove} onPhase={onPhase} />}

        {err.form && <p className="ferr" role="alert">{err.form}</p>}
        {step < 3 && <div className="row">
          {step > 0 && <button className="btn ghost" type="button" disabled={busy} onClick={() => { setErr({}); setStep((step - 1) as Step); }}>Back</button>}
          <span className="sp" />
          <span className="small muted">{left} of {limits.maxExperimentsMonth} experiments left this month</span>
          <button className="btn lime" type="submit" disabled={busy || reading || listening || needsConsent === "midway"} title={listening ? "Press Stop to finish speaking first" : undefined}>{busy ? "Saving…" : reading ? "Reading your brief…" : step === 2 ? "Save and build focus group" : "Continue"}</button>
        </div>}
      </form>}
      </div>
      </div>
    </div>
  );
}
