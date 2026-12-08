"use client";
/**
 * Console "Create a business" form (client): name, plan, products (Prove, Launch, Run; with Run, the industry and result),
 * routing preset and the owner's details.
 */

import Link from "next/link";
import { useRef, useState } from "react";
import { useRun } from "@/components/console/useRun";
import { money, num } from "@/shared/format";
import { COUNTRIES } from "@/shared/countries";
import { createBusiness } from "../../actions";
import { PRODUCTS, PRODUCT_INFO } from "@/modules/identity/entitlements";

type Plan = { key: string; name: string; fee: number; seats: number; credits: number };
type Route = "Standard" | "Lowest cost" | "Highest coverage";
const STEPS = ["Business", "Owner", "Plan and products", "Wallet and routing", "Check and create"];
/** Starts on no country (the person picks one) and on the chosen plan's included credits (QA review M7). */
const blank = (plans: Plan[]) => {
  const plan = plans.find((p) => p.key === "growth") ?? plans[0];
  return { name: "", website: "", country: "", industry: "", owner: "", email: "", plan: plan?.key ?? "", prove: false, launch: true, run: false, sms: false, runIndustry: "", runResult: "", units: String(plan?.credits ?? 0), route: "Standard" as Route };
};
/** Same rule as the server: empty, or a web address like company.com. */
const okWebsite = (w: string) => { const t = w.trim(); if (!t) return true; try { return !/\s/.test(t) && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`).hostname); } catch { return false; } };

/** Renders the create-a-business form. */
export function NewBusiness({ plans, presets, industries }: { plans: Plan[]; presets: { name: string; description: string }[]; industries: { industry: string; results: string[] }[] }) {
  const { run } = useRun();
  const [step, setStep] = useState(1);
  const [f, setF] = useState(() => blank(plans));
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<{ id: string; name: string; owner: string; credits: number } | null>(null);
  const panel = useRef<HTMLElement>(null);
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => { setF({ ...f, [k]: v }); setErr(""); };
  const plan = plans.find((p) => p.key === f.plan);

  const bad = (i: number) => {
    if (i === 1 && !f.name.trim()) return "Add the business name.";
    if (i === 1 && !okWebsite(f.website)) return "Enter the website, like company.com, or leave it empty.";
    if (i === 1 && !f.country) return "Choose the country.";
    if (i === 2 && !f.owner.trim()) return "Add the owner’s name.";
    if (i === 2 && !/^\S+@\S+\.\S+$/.test(f.email.trim())) return "Add a work email, like name@company.com.";
    if (i === 3 && !plan) return plans.length ? "Pick a plan." : "There are no plans yet. Add one in Plans, then come back.";
    if (i === 3 && !f.prove && !f.launch && !f.run) return "Turn on at least one product.";
    if (i === 3 && f.sms && !f.launch && !f.run) return "SMS texts from Launch or Run. Turn one of those on too.";
    if (i === 3 && f.run && !f.runIndustry) return "Choose the industry for Run.";
    if (i === 3 && f.run && !f.runResult) return "Choose the result for Run.";
    if (i === 4 && !(parseInt(f.units, 10) >= 0)) return "Enter the opening credits, or 0.";
    return "";
  };
  const go = (n: number) => {
    for (let j = 1; j < n; j++) { const e = bad(j); if (e) { setStep(j); setErr(e); return; } }
    setStep(n); setErr("");
    requestAnimationFrame(() => panel.current?.querySelector<HTMLElement>("input,select,button.opt")?.focus());
  };
  const next = async () => {
    const e = bad(step);
    if (e) return setErr(e);
    if (step < 5) return go(step + 1);
    for (let j = 1; j < 5; j++) { const e2 = bad(j); if (e2) { setStep(j); setErr(e2); return; } }
    setBusy(true);
    const r = await run(createBusiness({ name: f.name, website: f.website, country: f.country, industry: f.industry, ownerName: f.owner, ownerEmail: f.email,
      planKey: f.plan, prove: f.prove, launch: f.launch, run: f.run, sms: f.sms, runIndustry: f.run ? f.runIndustry : "", runResult: f.run ? f.runResult : "", credits: parseInt(f.units, 10) || 0, route: f.route }), {
      onOk: (res) => setMade({ id: String(res.data?.tenantId), name: String(res.data?.name), owner: String(res.data?.owner), credits: Number(res.data?.credits ?? 0) }),
    });
    setBusy(false);
    if (r) { setErr(r); if (/name already exists/.test(r)) setStep(1); if (/email/.test(r)) setStep(2); }
  };
  const review: [string, string][] = [["Business", f.name || "—"], ["Country", f.country], ["Owner", f.owner || "—"], ["Plan", plan?.name ?? "—"],
    ["Products", PRODUCTS.filter((k) => f[k]).map((k) => PRODUCT_INFO[k].name).join(", ") || "None"],
    ...(f.run ? [["Agents", f.runResult ? `${f.runIndustry} · ${f.runResult}` : "—"] as [string, string]] : []), ["Opening credits", num(parseInt(f.units, 10) || 0)], ["Routing", f.route]];

  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb"><Link href="/console/businesses">Businesses</Link></nav>
      <div className="ph"><div className="ph-l"><span className="eyebrow">New business</span><h1 className="display d-m">Create a business</h1>
        <p className="lede">Set up the workspace, pick the plan and invite the owner. They set up their own departments.</p></div></div>

      {made ? (
        <section className="hero" aria-live="polite"><div className="stack s8"><span className="eyebrow">Business created</span><b className="display d-m">{made.name}</b>
          <span className="sub">Invitation for {made.owner} is ready. {num(made.credits)} credits are in the wallet.</span></div>
          <div className="row"><Link className="btn lime" href={`/console/businesses/${made.id}`}>Open business</Link>
            <button type="button" className="btn dark-link" onClick={() => { setMade(null); setF(blank(plans)); setStep(1); }}>Create another</button></div></section>
      ) : (
        <div className="onb">
          <ol className="steps" aria-label="Steps" style={{ margin: 0, padding: 0, listStyle: "none" }}>
            {STEPS.map((l, i) => (
              <li key={l} style={{ display: "contents" }}><button type="button" className={"stp" + (step === i + 1 ? " on" : step > i + 1 ? " done" : "")} aria-current={step === i + 1 ? "step" : undefined} onClick={() => go(i + 1)}><b>{i + 1}</b>{l}</button></li>
            ))}
          </ol>
          <section className="panel pad stack" style={{ gap: 18 }} ref={panel}>
            {step === 1 && (<><h2 className="h2">Business</h2><div className="g2">
              <div className="field"><label htmlFor="n1">Business name</label><input id="n1" className="input" maxLength={200} autoComplete="organization" value={f.name} onChange={(e) => set("name", e.target.value)} /></div>
              <div className="field"><label htmlFor="n2">Website</label><input id="n2" className="input" maxLength={300} inputMode="url" autoComplete="url" placeholder="company.com" value={f.website} onChange={(e) => set("website", e.target.value)} /></div>
              <div className="field"><label htmlFor="n3">Country</label><select id="n3" className="select" value={f.country} onChange={(e) => set("country", e.target.value)}><option value="" disabled>Choose a country</option>{COUNTRIES.map((c) => <option key={c}>{c}</option>)}</select></div>
              <div className="field"><label htmlFor="n4">Industry</label><input id="n4" className="input" autoComplete="off" maxLength={120} value={f.industry} onChange={(e) => set("industry", e.target.value)} /></div>
            </div></>)}
            {step === 2 && (<><h2 className="h2">Owner</h2><p className="small muted">They get the invitation and run the business’s workspace.</p>
              <div className="field"><label htmlFor="w1">Full name</label><input id="w1" className="input" maxLength={200} autoComplete="off" value={f.owner} onChange={(e) => set("owner", e.target.value)} /></div>
              <div className="field"><label htmlFor="w2">Work email</label><input id="w2" className="input" type="email" maxLength={320} autoComplete="off" spellCheck={false} placeholder="name@company.com" value={f.email} onChange={(e) => set("email", e.target.value)} /></div></>)}
            {step === 3 && (<><h2 className="h2">Plan and products</h2>
              {!plans.length && <p className="small" role="status">There are no plans yet. Add one in <Link href="/console/plans">Plans</Link>, then come back.</p>}
              <div className="opts" role="group" aria-label="Plan">{plans.map((p) => (
                <button key={p.key} type="button" className={"opt" + (f.plan === p.key ? " on" : "")} aria-pressed={f.plan === p.key} onClick={() => { const was = plans.find((x) => x.key === f.plan); setF({ ...f, plan: p.key, units: f.units === String(was?.credits ?? "") ? String(p.credits) : f.units }); setErr(""); }}>
                  <b>{p.name}</b><span className="small">{money(p.fee)} a month</span><span className="tiny muted">{p.seats} seats · {num(p.credits)} credits</span></button>))}</div>
              {PRODUCTS.map((k) => (
                <div className="kv" key={k}><span><b style={{ color: "#111" }}>{PRODUCT_INFO[k].name}</b><br />{PRODUCT_INFO[k].plain} · {PRODUCT_INFO[k].blurb}</span>
                  <button type="button" className={"toggle" + (f[k] ? " on" : "")} role="switch" aria-checked={f[k]} aria-label={PRODUCT_INFO[k].name} onClick={() => set(k, !f[k])}></button></div>))}
              {f.run && (<div className="g2">
                <div className="field"><label htmlFor="r1">Agents: industry</label><select id="r1" className="select" value={f.runIndustry} onChange={(e) => setF({ ...f, runIndustry: e.target.value, runResult: "" })}>
                  <option value="" disabled>Choose an industry</option>{industries.map((x) => <option key={x.industry}>{x.industry}</option>)}</select></div>
                <div className="field"><label htmlFor="r2">Agents: result</label><select id="r2" className="select" value={f.runResult} disabled={!f.runIndustry} onChange={(e) => set("runResult", e.target.value)}>
                  <option value="" disabled>Choose a result</option>{(industries.find((x) => x.industry === f.runIndustry)?.results ?? []).map((r) => <option key={r}>{r}</option>)}</select></div>
              </div>)}</>)}
            {step === 4 && (<><h2 className="h2">Wallet and routing</h2>
              <div className="field"><label htmlFor="u1">Opening credits</label><input id="u1" className="input num" inputMode="numeric" autoComplete="off" value={f.units} onChange={(e) => set("units", e.target.value.replace(/[^0-9]/g, ""))} /></div>
              <span className="flabel" id="rt-l">Where their data comes from</span>
              <div className="opts" role="group" aria-labelledby="rt-l">{presets.map((p) => (
                <button key={p.name} type="button" className={"opt" + (f.route === p.name ? " on" : "")} aria-pressed={f.route === p.name} onClick={() => set("route", p.name as Route)}>
                  <b>{p.name}</b><span className="tiny muted">{p.description}</span></button>))}</div></>)}
            {step === 5 && (<><h2 className="h2">Check and create</h2><p className="small muted">Creating the business sends the owner an invitation.</p>
              <div>{review.map(([l, v]) => <div className="kv" key={l}><span>{l}</span><b>{v}</b></div>)}</div></>)}
            {err && <p className="err-t" role="alert">{err}</p>}
            <div className="row between">
              <button type="button" className="btn ghost" onClick={() => go(Math.max(1, step - 1))} disabled={step === 1}>Back</button>
              <button type="button" className="btn lime" onClick={next} disabled={busy} aria-busy={busy}>{step === 5 ? (busy ? "Creating…" : "Create business") : "Continue"}</button>
            </div>
          </section>
          <section className="panel"><div className="panel-h"><h2 className="h2">So far</h2></div><div className="pad">{review.map(([l, v]) => <div className="kv" key={l}><span>{l}</span><b>{v}</b></div>)}</div></section>
        </div>
      )}
    </>
  );
}
