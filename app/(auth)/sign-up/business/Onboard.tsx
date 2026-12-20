/**
 * The onboarding steps on `/sign-up/business` (products, business details, first invite). Kept client side so the
 * answers survive a reload; the server checks every one again when the business is created.
 */
"use client";
import Link from "next/link";
import { useEffect, useState, useTransition } from "react";
import { AuthFrame } from "@/components/business/AuthFrame";
import { finishOnboarding } from "./actions";

const okMail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e.trim());
const foc = (id: string) => setTimeout(() => document.getElementById(id)?.focus(), 30);
const KEY = "mf-onboard-2";
type Product = "prove" | "launch" | "run";
type StepKey = "here" | "biz" | "agents" | "size" | "invite";
type Draft = { st: StepKey; here: Product[]; n: string; ind: string; size: string; e: string; rind: string; rres: string };
/** "What are you here for?": the plain words sign-up uses for each product. */
const HERE: [Product, string, string][] = [["prove", "Research", "Test ideas, ads and markets before you spend"], ["launch", "Sales", "Find prospects, call, email and run the pipeline"],
  ["run", "Agents", "Agents answer, book, follow up and report for you"]];
const STEP_LABEL: Record<StepKey, string> = { here: "What you need", biz: "Business", agents: "Agents", size: "Team size", invite: "First invite" };
const COUNT = ["", "One", "Two", "Three", "Four", "Five"];
/** The steps for the products chosen: Agents asks for industry and result; the first invite is a salesperson, so only with Sales. */
const stepsFor = (here: Product[]): StepKey[] => ["here", "biz", ...(here.includes("run") ? ["agents" as const] : []), "size", ...(here.includes("launch") ? ["invite" as const] : [])];

/**
 * Design: flow-biz-02-onboard, with "What are you here for?" first (Run Stage 1). Every step stays in this browser until
 * the last step creates the business; the server checks every answer again.
 */
export function Onboard({ industries, sizes, runIndustries, finished = false }: { industries: string[]; sizes: string[]; runIndustries: { industry: string; results: string[] }[]; finished?: boolean }) {
  const [d, setD] = useState<Draft>({ st: "here", here: [], n: "", ind: "", size: "", e: "", rind: "", rres: "" });
  const [err, setErr] = useState<{ eh?: string; en?: string; ei?: string; eri?: string; err?: string; es?: string; ee?: string; gone?: boolean }>({});
  const [done, setDone] = useState<{ name: string; invited: boolean } | null>(null);
  const [busy, go] = useTransition();
  // Restore an unfinished draft after a reload (per-browser convenience only).
  useEffect(() => {
    // Storage only exists in the browser, so the draft can only be read after hydration.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    try { const x = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as Draft | null; if (x?.st && Array.isArray(x.here)) setD(x); } catch { /* storage blocked */ }
  }, []);
  const up = (p: Partial<Draft>) => setD((o) => { const n = { ...o, ...p }; try { sessionStorage.setItem(KEY, JSON.stringify(n)); } catch { /* storage blocked */ } return n; });

  const steps = stepsFor(d.here);
  const at = Math.max(0, steps.indexOf(d.st));
  const last = at === steps.length - 1;
  const results = runIndustries.find((x) => x.industry === d.rind)?.results ?? [];
  const FIRST: Record<StepKey, string> = { here: "h0", biz: "n", agents: "ri", size: "sz0", invite: "e" };

  const finish = (invite: boolean) => go(async () => {
    const r = await finishOnboarding({ business: d.n, industry: d.ind, teamSize: d.size, inviteEmail: invite ? d.e : null, hereFor: d.here,
      run: d.here.includes("run") ? { industry: d.rind, result: d.rres } : null });
    if (r.ok) { try { sessionStorage.removeItem(KEY); } catch { /* storage blocked */ } setDone(r); return; }
    setErr(r); up({ st: r.step }); foc(r.step === "biz" ? (r.en ? "n" : "ind") : r.step === "agents" ? (r.eri ? "ri" : "rr") : FIRST[r.step]);
  });

  const next = (ev: React.FormEvent) => {
    ev.preventDefault();
    if (d.st === "here") {
      if (!d.here.length) { setErr({ eh: "Choose at least one: Research, Sales or Agents." }); foc("h0"); return; }
    } else if (d.st === "biz") {
      const en = d.n.trim() ? "" : "Enter your business name.", ei = d.ind ? "" : "Choose an industry. Pick Other if none fits.";
      if (en || ei) { setErr({ en, ei }); foc(en ? "n" : "ind"); return; }
    } else if (d.st === "agents") {
      if (!d.rind) { setErr({ eri: "Choose your industry. Pick General business if none fits." }); foc("ri"); return; }
      if (!d.rres) { setErr({ err: "Choose the result you want your agents to deliver." }); foc("rr"); return; }
    } else if (d.st === "size") {
      if (!d.size) { setErr({ es: "Choose a team size." }); return; }
    } else {
      if (!okMail(d.e)) { setErr({ ee: "Enter an email like name@business.com, or skip for now." }); foc("e"); return; }
      finish(true); return;
    }
    if (last) { finish(false); return; }
    const to = steps[at + 1];
    setErr({}); up({ st: to }); foc(FIRST[to]);
  };
  const title = `${COUNT[steps.length] ?? steps.length} short steps.`;

  // `finished`: the business already exists (a reload after the last step), so only the way on is left.
  if (done || finished) return (
    <AuthFrame title="You’re all set." lede="You can change all of this later.">
      <div className="box">
        <h2 className="h1">{done ? `${done.name} is ready` : "Your business is ready"}</h2>
        <p>{done?.invited ? "The invitation is on its way. You have 14 days to try the Starter plan." : "You have 14 days to try the Starter plan."}</p>
        <p className="small muted">Owners turn on two-step sign-in first. It takes a minute.</p>
        <Link className="btn lime wide" href="/sign-in?setup=1">Open dashboard</Link>
      </div>
    </AuthFrame>
  );

  return (
    <AuthFrame title={title} lede="You can change all of this later.">
      <form noValidate onSubmit={next} aria-busy={busy}>
        <ol className="wiz" aria-label="Steps">{steps.map((k, i) => (
          <li key={k} className={at === i ? "on" : at > i ? "dn" : ""} aria-current={at === i ? "step" : undefined}>{i + 1}. {STEP_LABEL[k]}</li>))}</ol>
        {err.gone && <p className="ferr" role="alert">That took too long, so we stopped for safety. <Link href="/sign-up">Start again</Link>.</p>}
        {d.st === "here" && <>
          <h2 className="h1">What are you here for?</h2>
          <p className="muted">Pick one or more. You can add the others later from Billing.</p>
          <div className="opts" role="group" aria-label="What you’re here for" aria-describedby={err.eh ? "hx" : undefined}>{HERE.map(([k, l, b], i) => {
            const on = d.here.includes(k);
            return <button key={k} id={`h${i}`} type="button" className={"opt" + (on ? " on" : "")} aria-pressed={on}
              onClick={() => { up({ here: on ? d.here.filter((x) => x !== k) : [...d.here, k] }); setErr({}); }}><b>{l}</b><span className="small">{b}</span></button>;
          })}</div>
          {err.eh && <p className="ferr" id="hx" role="alert">{err.eh}</p>}
        </>}
        {d.st === "biz" && <>
          <h2 className="h1">Your business</h2>
          <div className="field"><label htmlFor="n">Business name</label>
            <input id="n" className="input" value={d.n} maxLength={200} onChange={(x) => { up({ n: x.target.value }); setErr({ ...err, en: "" }); }} aria-invalid={!!err.en} aria-describedby={err.en ? "nx" : undefined} autoComplete="organization"
              onBlur={() => { if (!d.n.trim()) setErr({ ...err, en: "Enter your business name." }); }} />
            {err.en && <p className="ferr" id="nx" role="alert">{err.en}</p>}</div>
          <div className="field"><label htmlFor="ind">Industry</label>
            <select id="ind" className="select" value={d.ind} onChange={(x) => { up({ ind: x.target.value }); setErr({ ...err, ei: "" }); }} aria-invalid={!!err.ei} aria-describedby={err.ei ? "indx" : undefined}>
              <option value="">Choose one</option>{industries.map((o) => <option key={o}>{o}</option>)}</select>
            {err.ei && <p className="ferr" id="indx" role="alert">{err.ei}</p>}</div>
        </>}
        {d.st === "agents" && <>
          <h2 className="h1">What should your agents deliver?</h2>
          <p className="muted">Pick your industry, then the one result you want first. We agree the exact target with you before any work starts.</p>
          <div className="field"><label htmlFor="ri">Your industry</label>
            <select id="ri" className="select" value={d.rind} onChange={(x) => { up({ rind: x.target.value, rres: "" }); setErr({}); }} aria-invalid={!!err.eri} aria-describedby={err.eri ? "rix" : undefined}>
              <option value="">Choose one</option>{runIndustries.map((o) => <option key={o.industry}>{o.industry}</option>)}</select>
            {err.eri && <p className="ferr" id="rix" role="alert">{err.eri}</p>}</div>
          {d.rind && <>
            <span className="flabel" id="rrl">The result you want</span>
            <div className="opts" role="radiogroup" aria-labelledby="rrl" aria-describedby={err.err ? "rrx" : undefined}>{results.map((r, i) => (
              <button key={r} id={i === 0 ? "rr" : undefined} type="button" role="radio" className={"opt" + (d.rres === r ? " on" : "")} aria-checked={d.rres === r}
                onClick={() => { up({ rres: r }); setErr({}); }}><b>{r}</b></button>))}</div>
            {err.err && <p className="ferr" id="rrx" role="alert">{err.err}</p>}
          </>}
        </>}
        {d.st === "size" && <>
          <h2 className="h1">How big is your team?</h2>
          <div className="opts" role="group" aria-label="Team size" aria-describedby={err.es ? "szx" : undefined}>{sizes.map((l, i) => (
            <button key={l} id={`sz${i}`} type="button" className={"opt" + (d.size === l ? " on" : "")} aria-pressed={d.size === l} onClick={() => { up({ size: l }); setErr({}); }}><b>{l}</b></button>))}</div>
          {err.es && <p className="ferr" id="szx" role="alert">{err.es}</p>}
        </>}
        {d.st === "invite" && <>
          <h2 className="h1">Invite your first salesperson</h2>
          <p className="muted">They get a link to join {d.n.trim()}.</p>
          <div className="field"><label htmlFor="e">Their work email</label>
            <input id="e" className="input" value={d.e} onChange={(x) => { up({ e: x.target.value }); setErr({ ...err, ee: "" }); }} aria-invalid={!!err.ee} aria-describedby={err.ee ? "ex" : undefined} type="email" autoComplete="off" spellCheck={false} maxLength={320} />
            {err.ee && <p className="ferr" id="ex" role="alert">{err.ee}</p>}</div>
        </>}
        <div className="row">
          {at > 0 && <button className="btn ghost" type="button" onClick={() => { setErr({}); up({ st: steps[at - 1] }); }}>Back</button>}
          <span className="sp" />
          {d.st === "invite" && <button className="btn quiet" type="button" disabled={busy} onClick={() => finish(false)}>Skip for now</button>}
          <button className="btn lime" type="submit" disabled={busy}>{d.st === "invite" ? "Send invite" : last ? "Create business" : "Continue"}</button>
        </div>
      </form>
    </AuthFrame>
  );
}
