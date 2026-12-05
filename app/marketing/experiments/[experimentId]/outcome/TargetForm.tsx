"use client";
/**
 * Desired-outcome target form (client): what result to aim for and how many rounds to allow.
 */

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { startOutcome } from "../actions";

type Kind = "positive_share" | "option_beats" | "backlash_low" | "option_score";
const KINDS: { k: Kind; l: string; hint: string }[] = [
  { k: "positive_share", l: "Share who say yes", hint: "For example 60% purchase intent among Texas clinic owners, or price accepted by 50% of the buying group." },
  { k: "option_beats", l: "One option beats another", hint: "For example our ad above the competitor’s. This is predicted appeal, not a click-through rate." },
  { k: "backlash_low", l: "Backlash risk low", hint: "Few negative reactions and no serious objection raised by many." },
  { k: "option_score", l: "An option’s score", hint: "For example the new offer scores at least 70 out of 100." },
];

/** Stating a target: a short form that builds the sentence, so the platform always knows exactly what it measures. */
export function TargetForm({ experimentId, segments, options }: { experimentId: string; segments: string[]; options: string[] }) {
  const router = useRouter();
  const [kind, setKind] = useState<Kind>("positive_share");
  const [percent, setPercent] = useState(60);
  const [segment, setSegment] = useState("");
  const [option, setOption] = useState(options[0] ?? "");
  const [rival, setRival] = useState(options[1] ?? "");
  const [maxNeg, setMaxNeg] = useState(15);
  const [minScore, setMinScore] = useState(70);
  const [err, setErr] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const target = kind === "positive_share" ? { kind, percent, ...(segment ? { segment } : {}) }
    : kind === "option_beats" ? { kind, option, rival }
    : kind === "backlash_low" ? { kind, maxNegativePercent: maxNeg }
    : { kind, minScore, ...(option ? { option } : {}) };
  const sentence = kind === "positive_share" ? `At least ${percent}% say yes${segment ? ` among ${segment}` : ""}`
    : kind === "option_beats" ? `“${option}” scores above “${rival}”`
    : kind === "backlash_low" ? `No more than ${maxNeg}% negative, and no serious objection raised by many`
    : `${option ? `“${option}”` : "The best option"} scores at least ${minScore} out of 100`;
  const submit = () => start(async () => {
    setErr(null);
    const r = await startOutcome(experimentId, target);
    if (!r.ok) { setErr(r.error); return; }
    router.push(`/marketing/experiments/${experimentId}/outcome?goal=${r.data.goalId}`);
    router.refresh();
  });
  const num = (id: string, label: string, v: number, set: (n: number) => void, min: number, max: number, suffix: string) => (
    <div className="field"><label className="flabel" htmlFor={id}>{label}</label>
      <div className="row" style={{ gap: 6 }}><input id={id} className="input" type="number" inputMode="numeric" min={min} max={max} value={v} onChange={(e) => set(Number(e.target.value))} style={{ maxWidth: 110 }} /><span className="small">{suffix}</span></div></div>
  );
  const pick = (id: string, label: string, v: string, set: (s: string) => void, xs: string[], empty?: string) => (
    <div className="field"><label className="flabel" htmlFor={id}>{label}</label>
      <select id={id} className="select" value={v} onChange={(e) => set(e.target.value)}>{empty !== undefined && <option value="">{empty}</option>}{xs.map((x) => <option key={x}>{x}</option>)}</select></div>
  );
  return (
    <form className="panel pad stack s20" onSubmit={(e) => { e.preventDefault(); submit(); }} noValidate aria-labelledby="tf-h">
      <h2 className="h2" id="tf-h">What result do you want?</h2>
      <fieldset className="stack s8" style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="flabel">Kind of target</legend>
        {KINDS.filter((x) => (x.k === "option_beats" ? options.length >= 2 : true)).map((x) => (
          <label key={x.k} className="row top-a" style={{ gap: 8 }}>
            <input type="radio" name="kind" value={x.k} checked={kind === x.k} onChange={() => setKind(x.k)} />
            <span className="stack s4"><b className="small">{x.l}</b><span className="tiny muted">{x.hint}</span></span>
          </label>
        ))}
      </fieldset>
      <div className="row">
        {kind === "positive_share" && <>{num("t-pct", "At least", percent, setPercent, 1, 100, "% say yes")}{segments.length > 0 && pick("t-seg", "Among", segment, setSegment, segments, "Everyone in the panel")}</>}
        {kind === "option_beats" && <>{pick("t-opt", "Option", option, setOption, options)}{pick("t-riv", "Scores above", rival, setRival, options)}</>}
        {kind === "backlash_low" && num("t-neg", "No more than", maxNeg, setMaxNeg, 0, 50, "% negative")}
        {kind === "option_score" && <>{options.length > 0 && pick("t-opt2", "Option", option, setOption, options, "The best option")}{num("t-min", "Scores at least", minScore, setMinScore, 1, 100, "out of 100")}</>}
      </div>
      <div className="notice"><span><b>Your target:</b> {sentence}.</span></div>
      {err && <div className="notice alert" role="alert">{err}</div>}
      <div><button type="submit" className="btn lime" disabled={pending}>Set target and propose changes</button></div>
      <span className="tiny muted">Setting a target is free. Each round of changes shows its credit cost and waits for your marketing lead’s yes.</span>
    </form>
  );
}
