/**
 * Ads page forms (client): launch an approved ad, report its results (typed or pasted from the ad platform's export) and
 * stop it. Every field has a visible label; checks run on leaving a field and the server checks everything again.
 */
"use client";
import { useState, useTransition } from "react";
import { Field } from "@/components/ui/Field";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { launchAd, pasteAd, reportAd, stopAd, type AdsOut } from "./actions";

const today = () => new Date().toISOString().slice(0, 10);
type Errs = Record<string, string | undefined>;
/** Where an ad can run, as the module names them (kept in step with CHANNEL_LABEL in products/launch/ads/launches.ts). */
const CHANNELS: [string, string][] = [["meta", "Facebook and Instagram"], ["google", "Google"], ["linkedin", "LinkedIn"], ["tiktok", "TikTok"], ["other", "Somewhere else"]];
/** What kind of ad it is, with what it means (kept in step with CATEGORY_LABEL and CATEGORY_NOTE in products/launch/ads/launches.ts). */
const CATEGORIES: [string, string, string][] = [
  ["none", "None of these", ""],
  ["housing", "Housing", "Declare it as a housing ad on the ad platform. You can’t target by age, gender, postcode or lookalike audiences."],
  ["employment", "Jobs", "Declare it as an employment ad on the ad platform. You can’t target by age, gender, postcode or lookalike audiences."],
  ["financial", "Credit, loans or other financial products", "Declare it as a financial products ad on the ad platform. You can’t target by age, gender, postcode or lookalike audiences."],
  ["politics", "Politics, elections or social issues", "Get authorised for political ads on the ad platform first and add a “paid for by” label. These ads can’t run in the EU."],
];
/** Countries typed as "NG, GB" become ["NG", "GB"]; the server checks each code. */
const countryList = (raw: string) => raw.split(/[\s,;]+/).map((c) => c.trim().toUpperCase()).filter(Boolean);

/** Puts a refusal on its field, or on the form when it has none. */
function place(r: AdsOut, fields: readonly string[]): Errs {
  return r.ok ? {} : { [r.field && fields.includes(r.field) ? r.field : "form"]: r.error };
}

/** Records that an approved ad is live, then shows the tracked link to paste into the ad. */
export function LaunchForm({ draftId, headline }: { draftId: string; headline: string }) {
  const F = ["channel", "landingUrl", "dailyBudget", "startedOn", "countries", "category", "arconRef"] as const;
  const [v, setV] = useState({ channel: "meta", landingUrl: "", dailyBudget: "", startedOn: today(), countries: "", category: "none", arconRef: "" });
  const nigeria = countryList(v.countries).includes("NG");
  const note = CATEGORIES.find(([k]) => k === v.category)?.[2] ?? "";
  const [e, setE] = useState<Errs>({});
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [pending, start] = useTransition();
  const set = (k: keyof typeof v) => (ev: { target: { value: string } }) => { setV({ ...v, [k]: ev.target.value }); setE({ ...e, [k]: undefined, form: undefined }); };
  const blurUrl = () => { if (v.landingUrl && !/^https:\/\/[^\s/]+\.[^\s]+/i.test(v.landingUrl)) setE((x) => ({ ...x, landingUrl: "Use the https:// address of your landing page." })); };

  if (link) {
    return (
      <div className="stack" role="status">
        <p className="small"><b>Recorded as live.</b> Use this tracked link as the ad’s destination, so visits and leads trace back to this ad.</p>
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          <code className="small" style={{ fontFamily: "var(--mono)", wordBreak: "break-all", flex: "1 1 260px" }}>{link}</code>
          <button type="button" className="btn sm" onClick={async () => { try { await navigator.clipboard.writeText(link); setCopied(true); } catch { setCopied(false); } }}>
            {copied ? "Copied" : "Copy link"}</button>
        </div>
      </div>
    );
  }
  return (
    <form className="stack" noValidate aria-label={`Launch “${headline}”`} onSubmit={(ev) => { ev.preventDefault(); start(async () => {
      const r = await launchAd({ draftId, ...v, countries: countryList(v.countries), arconRef: nigeria ? v.arconRef : null });
      if (r.ok) setLink(r.trackedUrl ?? null); else setE(place(r, F));
    }); }}>
      <div className="g2">
        <Field label="Where is it running?" error={e.channel}>
          {(p) => <select className="select" {...p} value={v.channel} onChange={set("channel")}>{CHANNELS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>}
        </Field>
        <Field label="Day it started" error={e.startedOn}>
          {(p) => <input className={"input" + (e.startedOn ? " err" : "")} type="date" {...p} value={v.startedOn} max={today()} onChange={set("startedOn")} />}
        </Field>
      </div>
      <Field label="Landing page" help="The page the ad sends people to, like https://yourbusiness.com/offer" error={e.landingUrl}>
        {(p) => <input className={"input" + (e.landingUrl ? " err" : "")} type="url" inputMode="url" autoComplete="url" {...p} value={v.landingUrl} maxLength={500} onChange={set("landingUrl")} onBlur={blurUrl} />}
      </Field>
      <Field label="Daily budget (optional)" help="In your billing currency, for example 40" error={e.dailyBudget}>
        {(p) => <input className={"input" + (e.dailyBudget ? " err" : "")} inputMode="decimal" {...p} value={v.dailyBudget} maxLength={12} onChange={set("dailyBudget")} style={{ maxWidth: 200 }} />}
      </Field>
      <div className="g2">
        <Field label="Countries it’s shown in" help="Two-letter codes, separated by commas, like NG, GH, GB" error={e.countries}>
          {(p) => <input className={"input" + (e.countries ? " err" : "")} {...p} value={v.countries} maxLength={100} autoCapitalize="characters" onChange={set("countries")} />}
        </Field>
        <Field label="Is it about any of these?" help={note || undefined} error={e.category}>
          {(p) => <select className="select" {...p} value={v.category} onChange={set("category")}>{CATEGORIES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>}
        </Field>
      </div>
      {nigeria && (
        <Field label="ARCON vetting approval number" help="Ads shown in Nigeria must be vetted by ARCON before they run." error={e.arconRef}>
          {(p) => <input className={"input" + (e.arconRef ? " err" : "")} {...p} value={v.arconRef} maxLength={60} onChange={set("arconRef")} style={{ maxWidth: 280 }} />}
        </Field>
      )}
      {e.form && <p className="err-t" role="alert">{e.form}</p>}
      <div><button type="submit" className="btn lime" disabled={pending} aria-busy={pending}>{pending ? "Saving…" : "Record launch"}</button></div>
    </form>
  );
}

/** Reports a live ad's results: one period typed in, or many rows pasted from the ad platform's export. */
export function ResultsForm({ launchId, startedOn }: { launchId: string; startedOn: string }) {
  const F = ["periodStart", "periodEnd", "impressions", "clicks", "conversions", "spend", "text"] as const;
  const [mode, setMode] = useState<"type" | "paste">("type");
  const [v, setV] = useState({ periodStart: startedOn, periodEnd: today(), impressions: "", clicks: "", conversions: "", spend: "" });
  const [text, setText] = useState("");
  const [e, setE] = useState<Errs>({});
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const set = (k: keyof typeof v) => (ev: { target: { value: string } }) => { setV({ ...v, [k]: ev.target.value }); setE({ ...e, [k]: undefined, form: undefined }); setMsg(null); };
  const whole = (k: "impressions" | "clicks" | "conversions") => () => { if (v[k] && !/^[\d,]+$/.test(v[k].trim())) setE((x) => ({ ...x, [k]: "Use a whole number." })); };

  function submit(ev: React.FormEvent) {
    ev.preventDefault();
    start(async () => {
      const r = mode === "type" ? await reportAd({ launchId, ...v }) : await pasteAd({ launchId, text });
      if (r.ok) { setMsg(r.message); setE({}); if (mode === "type") setV({ ...v, impressions: "", clicks: "", conversions: "", spend: "" }); else setText(""); return; }
      setE(place(r, F));
    });
  }

  return (
    <form className="stack" noValidate onSubmit={submit} aria-label="Report results">
      <div className="row" role="radiogroup" aria-label="How to add results" style={{ gap: 6 }}>
        <button type="button" role="radio" aria-checked={mode === "type"} className={"btn sm" + (mode === "type" ? " dark" : " ghost")} onClick={() => { setMode("type"); setE({}); }}>Type one period</button>
        <button type="button" role="radio" aria-checked={mode === "paste"} className={"btn sm" + (mode === "paste" ? " dark" : " ghost")} onClick={() => { setMode("paste"); setE({}); }}>Paste from a spreadsheet</button>
      </div>
      {mode === "type" ? (<>
        <div className="g2">
          <Field label="First day" error={e.periodStart}>{(p) => <input className={"input" + (e.periodStart ? " err" : "")} type="date" {...p} value={v.periodStart} min={startedOn} max={today()} onChange={set("periodStart")} />}</Field>
          <Field label="Last day" error={e.periodEnd}>{(p) => <input className={"input" + (e.periodEnd ? " err" : "")} type="date" {...p} value={v.periodEnd} min={v.periodStart} max={today()} onChange={set("periodEnd")} />}</Field>
        </div>
        <div className="g2">
          <Field label="Impressions" error={e.impressions}>{(p) => <input className={"input" + (e.impressions ? " err" : "")} inputMode="numeric" {...p} value={v.impressions} onChange={set("impressions")} onBlur={whole("impressions")} />}</Field>
          <Field label="Clicks" error={e.clicks}>{(p) => <input className={"input" + (e.clicks ? " err" : "")} inputMode="numeric" {...p} value={v.clicks} onChange={set("clicks")} onBlur={whole("clicks")} />}</Field>
        </div>
        <div className="g2">
          <Field label="Conversions" help="Leads or sales the ad brought in. Use 0 if none." error={e.conversions}>{(p) => <input className={"input" + (e.conversions ? " err" : "")} inputMode="numeric" {...p} value={v.conversions} onChange={set("conversions")} onBlur={whole("conversions")} />}</Field>
          <Field label="Spend" help="For example 125.40" error={e.spend}>{(p) => <input className={"input" + (e.spend ? " err" : "")} inputMode="decimal" {...p} value={v.spend} onChange={set("spend")} />}</Field>
        </div>
      </>) : (
        <Field label="Rows from your ad platform’s export" help="Columns in this order: first day, last day, impressions, clicks, conversions, spend. Dates like 2026-12-01. A header row is fine." error={e.text}>
          {(p) => <textarea className={"textarea" + (e.text ? " err" : "")} {...p} rows={6} style={{ fontFamily: "var(--mono)" }} value={text} maxLength={20000} onChange={(ev) => { setText(ev.target.value); setE({}); setMsg(null); }}
            placeholder={"2026-12-01,2026-12-01,1200,31,2,48.10"} />}
        </Field>
      )}
      {e.form && <p className="err-t" role="alert">{e.form}</p>}
      {msg && <p className="small" role="status">{msg}</p>}
      <div><button type="submit" className="btn" disabled={pending} aria-busy={pending}>{pending ? "Saving…" : "Save results"}</button></div>
    </form>
  );
}

/** Stops a live ad after a confirmation (results already reported stay; none can be added after today). */
export function StopButton({ launchId, headline }: { launchId: string; headline: string }) {
  const [open, setOpen] = useState(false);
  return (<>
    <button type="button" className="btn sm ghost" onClick={() => setOpen(true)}>Mark as stopped</button>
    <ConfirmDialog open={open} onCancel={() => setOpen(false)}
      options={{ title: "Mark this ad as stopped?", description: `“${headline}” will show as stopped from today. Results you’ve reported stay, and you can’t add results after today. Pause the ad on the ad platform too.`, verb: "Mark as stopped" }}
      onConfirm={async () => { const r = await stopAd(launchId); if (!r.ok) return r.error; setOpen(false); }} />
  </>);
}
