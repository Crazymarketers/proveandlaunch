"use client";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import * as A from "../actions";

/**
 * Company settings → Phone. The owner buys and releases the business's numbers (paid in credits every month), decides
 * whether calls are recorded, and fills in the carrier registration texting needs. The voice account is ProveAndLaunch's,
 * so no service is named here. Buying asks for confirmation with the price; releasing asks for the number's last four digits.
 */
type Num = { id: string; e164: string; display: string; status: "ordering" | "active" | "suspended" | "released" | "failed"; texting: string; monthlyCredits: number; nextCharge: string | null };
type Choice = { e164: string; locality: string; region: string; texting: boolean; credits: number };
type RegStatus = "none" | "draft" | "submitted" | "pending" | "approved" | "rejected";
/**
 * Everything the Phone tab shows: the business's numbers, recording, price in credits and the texting registration.
 * Null when the settings could not be loaded (the tab then shows its error state).
 */
export type PhoneView = {
  numbers: Num[]; recordCalls: boolean; price: number; credits: number; consentMessage: string;
  registration: { status: RegStatus; note: string | null; summary: { legalName: string; displayName: string; useCase: string; einMasked: string; vertical: string } | null;
    details: Record<string, string> | null; updated: string | null };
  useCases: [string, string][]; verticals: string[];
  /** Whether the business has the SMS add-on. Without it the registration form is replaced by a pointer to Billing. */
  sms: boolean;
} | null;

const fmt = (e: string) => `(${e.slice(2, 5)}) ${e.slice(5, 8)}-${e.slice(8)}`;
const STATUS: Record<Num["status"], [string, string]> = { active: ["Active", "tag ok"], ordering: ["Setting up", "tag"], suspended: ["Paused: not enough credits", "tag alert"], released: ["Released", "tag"], failed: ["Failed", "tag alert"] };
const TEXTING: Record<string, string> = { approved: "Texting on", pending: "Texting pending", failed: "Texting couldn’t be switched on", unregistered: "Calls only until texting is approved" };
const REG: Record<RegStatus, [string, string]> = { none: ["Not started", "tag"], draft: ["Waiting for review", "tag"], submitted: ["With the carriers", "tag"], pending: ["With the carriers", "tag"], approved: ["Approved", "tag ok"], rejected: ["Needs changes", "tag alert"] };

/**
 * Settings → Phone for the owner: buy and release numbers, turn call recording on or off, and fill in the texting
 * registration.
 */
export function PhoneTab({ phone }: { phone: PhoneView }) {
  if (phone === null) {
    return <section className="panel pad" style={{ maxWidth: 720 }}><p className="ferr" role="alert" style={{ margin: 0 }}>We couldn’t load your phone settings. Nothing was changed. Reload the page to try again.</p></section>;
  }
  return (
    <div className="stack" style={{ gap: 20, maxWidth: 720 }}>
      <Numbers phone={phone} />
      <Recording phone={phone} />
      <Texting phone={phone} />
    </div>
  );
}

function Numbers({ phone }: { phone: NonNullable<PhoneView> }) {
  const { run, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const [area, setArea] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [choices, setChoices] = useState<Choice[] | null>(null);
  const [searching, setSearching] = useState(false);

  async function search(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    if (!/^[2-9]\d{2}$/.test(area.trim())) { setErr("Enter a three-digit US area code, like 512."); return; }
    setSearching(true);
    await run(A.searchPhoneNumbers({ areaCode: area.trim() }), { onOk: (r) => setChoices((r.data?.choices as Choice[]) ?? []), onFail: (r) => setErr(r.error) });
    setSearching(false);
  }
  const buy = (c: Choice) => ask({
    title: `Buy ${fmt(c.e164)}?`, verb: `Buy for ${c.credits} credits`,
    description: `${c.credits} credits now for the first month, then ${c.credits} credits every month until you release it. You have ${phone.credits.toLocaleString("en-US")} credits.`,
  }, () => run(A.buyPhoneNumber({ e164: c.e164, credits: c.credits }), { onOk: () => { setChoices(null); setArea(""); } }));
  const release = (n: Num) => ask({
    title: `Release ${n.display}?`, danger: true, verb: "Release number", typeToConfirm: n.e164.slice(-4),
    description: "Your team can’t call or text from it any more, and people who call it won’t reach you. You can’t get the same number back. Credits already paid aren’t refunded.",
  }, () => run(A.releasePhoneNumber({ numberId: n.id, typed: n.e164.slice(-4) })));

  return (
    <section className="panel" aria-labelledby="ph-n">
      <div className="panel-h" style={{ flexWrap: "wrap", gap: 8 }}>
        <div className="stack s4"><h2 className="h2" id="ph-n">Phone numbers</h2>
          <span className="small muted">Your team calls and texts leads from these. Each costs {phone.price} credits a month.</span></div>
      </div>
      {phone.numbers.length ? (
        <ul className="list" aria-label="Your numbers">
          {phone.numbers.map((n) => (
            <li key={n.id} className="li" style={{ flexWrap: "wrap", gap: 8 }}>
              <span className="grow"><b className="num">{n.display}</b><small>{TEXTING[n.texting] ?? ""}{n.nextCharge && n.status !== "ordering" ? ` · next ${n.monthlyCredits} credits on ${n.nextCharge}` : ""}</small></span>
              <span className={STATUS[n.status][1]}>{STATUS[n.status][0]}</span>
              <button type="button" className="btn ghost sm" disabled={pending} onClick={() => release(n)}>Release</button>
            </li>
          ))}
        </ul>
      ) : <div className="panel empty" style={{ border: 0 }}><b>No numbers yet</b><span className="small muted">Buy one below so your team can call from the lead page.</span></div>}
      <div className="pad stack" style={{ gap: 12 }}>
        <form className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "flex-end" }} onSubmit={search} noValidate>
          <div className="field" style={{ minWidth: 160 }}>
            <label htmlFor="ph-area">Area code</label>
            <input id="ph-area" className={"input" + (err ? " err" : "")} inputMode="numeric" autoComplete="off" maxLength={3} value={area}
              onChange={(e) => { setArea(e.target.value.replace(/\D/g, "")); if (err) setErr(null); }} aria-invalid={!!err} aria-describedby={err ? "ph-area-e" : undefined} />
          </div>
          <button type="submit" className="btn lime" disabled={searching} aria-busy={searching}>{searching ? "Finding numbers…" : "Find numbers"}</button>
        </form>
        {err && <p className="ferr" id="ph-area-e" role="alert" style={{ margin: 0 }}>{err}</p>}
        {choices && (choices.length ? (
          <ul className="list" aria-label="Numbers you can buy" style={{ border: "1px solid var(--line, #E4E4E0)", borderRadius: 10 }}>
            {choices.map((c) => (
              <li key={c.e164} className="li" style={{ flexWrap: "wrap", gap: 8 }}>
                <span className="grow"><b className="num">{fmt(c.e164)}</b><small>{[c.locality, c.region].filter(Boolean).join(", ") || "United States"} · {c.credits} credits a month</small></span>
                <button type="button" className="btn sm" disabled={pending} onClick={() => buy(c)}>Buy</button>
              </li>
            ))}
          </ul>
        ) : <p className="small muted" role="status" style={{ margin: 0 }}>No numbers free in that area code. Try a nearby one.</p>)}
      </div>
      {dialog}
    </section>
  );
}

function Recording({ phone }: { phone: NonNullable<PhoneView> }) {
  const { fire, run, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const toggle = () => phone.recordCalls
    ? ask({ title: "Stop recording calls?", verb: "Stop recording", description: "New calls won’t be recorded or transcribed, so the assistant can’t write call summaries. Recordings you already have are kept." },
      () => run(A.setCallRecording({ on: false })))
    : fire(A.setCallRecording({ on: true }));
  return (
    <section className="panel" aria-labelledby="ph-r">
      <div className="list">
        <div className="li" style={{ flexWrap: "wrap", gap: 8 }}>
          <span className="grow"><b id="ph-r">Record and transcribe calls</b>
            <small>{phone.recordCalls ? `On. Before anyone is connected they hear: “${phone.consentMessage}” Recordings are stored encrypted for your business only.` : "Off. Calls aren’t recorded and no call summaries are written."}</small></span>
          <button type="button" className="btn ghost sm" role="switch" aria-checked={phone.recordCalls} aria-labelledby="ph-r" disabled={pending} onClick={toggle}>{phone.recordCalls ? "Turn off" : "Turn on"}</button>
        </div>
      </div>
      {dialog}
    </section>
  );
}

const FIELDS: [key: string, label: string, hint?: string][] = [
  ["legalName", "Legal business name", "Exactly as on your tax registration"], ["displayName", "Name people see in texts"], ["ein", "US tax number (EIN)", "9 digits. Stored encrypted; we only show the last four."],
  ["website", "Website", "https:// address"], ["email", "Support email"], ["phone", "Business phone", "Like +15125550142"],
  ["street", "Street address"], ["city", "City"], ["state", "State", "Two letters, like TX"], ["postalCode", "ZIP code"],
];
const LONG: [key: string, label: string, hint: string][] = [
  ["description", "What you text people about", "At least 40 characters. Carriers read this."],
  ["messageFlow", "How people agree to get texts", "Where and how someone gives you their number and agrees to texts. At least 40 characters."],
  ["sample1", "Sample text 1", "A real example of a text your team sends"], ["sample2", "Sample text 2", "Another example"],
];

function Texting({ phone }: { phone: NonNullable<PhoneView> }) {
  const { run, pending } = useRun();
  const r = phone.registration;
  const locked = r.status === "submitted" || r.status === "pending" || r.status === "approved";
  const [open, setOpen] = useState(r.status === "none" || r.status === "rejected");
  const [v, setV] = useState<Record<string, string>>({ entityType: "PRIVATE_PROFIT", vertical: phone.verticals[0] ?? "", useCase: phone.useCases[0]?.[0] ?? "", ...(r.details ?? {}), ein: "" });
  const [err, setErr] = useState<{ field?: string; msg: string } | null>(null);
  const set = (k: string) => (e: { target: { value: string } }) => { setV({ ...v, [k]: e.target.value }); if (err?.field === k) setErr(null); };
  const fe = (k: string) => (err?.field === k ? err.msg : null);

  async function save(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    const missing = [...FIELDS, ...LONG].find(([k]) => !String(v[k] ?? "").trim());
    if (missing) { setErr({ field: missing[0], msg: `Fill in ${missing[1].toLowerCase()}.` }); document.getElementById(`tr-${missing[0]}`)?.focus(); return; }
    await run(A.saveTextingRegistration(v), { onOk: () => setOpen(false), onFail: (x) => { setErr({ field: x.field || undefined, msg: x.error }); if (x.field) document.getElementById(`tr-${x.field}`)?.focus(); } });
  }

  return (
    <section className="panel" aria-labelledby="ph-t">
      <div className="panel-h" style={{ flexWrap: "wrap", gap: 8 }}>
        <div className="stack s4"><h2 className="h2" id="ph-t">Texting registration</h2>
          <span className="small muted">US carriers only deliver business texts from registered businesses. Fill this in once; we submit it and pay the carrier fees.</span></div>
        <span className={REG[r.status][1]}>{REG[r.status][0]}</span>
      </div>
      <div className="pad stack" style={{ gap: 12 }}>
        {!phone.sms && <p className="notice" role="note" style={{ margin: 0 }}>Texting is part of SMS, which your business doesn’t have yet. <Link href="/app/billing">Ask to add SMS in Billing</Link>. Calls work without it.</p>}
        {phone.sms && r.status === "rejected" && r.note && <p className="notice alert" role="note" style={{ margin: 0 }}>The carriers asked for changes: {r.note}</p>}
        {r.summary && !open && (
          <p className="small" style={{ margin: 0 }}><b>{r.summary.legalName}</b> · texts as “{r.summary.displayName}” · {r.summary.useCase} · tax number {r.summary.einMasked}{r.updated ? ` · updated ${r.updated}` : ""}</p>
        )}
        {r.status === "approved" && <p className="small muted" style={{ margin: 0 }}>Texting is on for your numbers. Every text ends with how to opt out, and a STOP reply blocks texts and calls to that person everywhere.</p>}
        {locked && r.status !== "approved" && <p className="small muted" style={{ margin: 0 }}>Carriers usually decide within a few days. Your team can call meanwhile; texting starts when this is approved.</p>}
        {phone.sms && !locked && !open && <button type="button" className="btn ghost" style={{ alignSelf: "flex-start" }} onClick={() => setOpen(true)}>Edit details</button>}
        {phone.sms && !locked && open && (
          <form className="stack" style={{ gap: 12 }} onSubmit={save} noValidate aria-label="Texting registration">
            <div className="grid2" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
              {FIELDS.map(([k, label, hint]) => (
                <div className="field" key={k}>
                  <label htmlFor={`tr-${k}`}>{label}</label>
                  <input id={`tr-${k}`} className={"input" + (fe(k) ? " err" : "")} value={v[k] ?? ""} onChange={set(k)} autoComplete="off" maxLength={200}
                    type={k === "ein" ? "password" : k === "email" ? "email" : "text"} aria-invalid={!!fe(k)} aria-describedby={fe(k) ? `tr-${k}-e` : hint ? `tr-${k}-h` : undefined} />
                  {fe(k) ? <p className="ferr" id={`tr-${k}-e`} role="alert">{fe(k)}</p> : hint && <span className="small muted" id={`tr-${k}-h`}>{hint}</span>}
                </div>
              ))}
              <div className="field"><label htmlFor="tr-entityType">Type of business</label>
                <select id="tr-entityType" className="select" value={v.entityType} onChange={set("entityType")}>
                  <option value="PRIVATE_PROFIT">Private company</option><option value="PUBLIC_PROFIT">Public company</option><option value="NON_PROFIT">Non-profit</option></select></div>
              <div className="field"><label htmlFor="tr-vertical">Industry</label>
                <select id="tr-vertical" className="select" value={v.vertical} onChange={set("vertical")}>
                  {phone.verticals.map((x) => <option key={x} value={x}>{x.charAt(0) + x.slice(1).toLowerCase().replace(/_/g, " ")}</option>)}</select></div>
              <div className="field"><label htmlFor="tr-useCase">Kind of texts</label>
                <select id="tr-useCase" className="select" value={v.useCase} onChange={set("useCase")}>
                  {phone.useCases.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
            </div>
            {LONG.map(([k, label, hint]) => (
              <div className="field" key={k}>
                <label htmlFor={`tr-${k}`}>{label}</label>
                <textarea id={`tr-${k}`} className={"textarea input" + (fe(k) ? " err" : "")} rows={k.startsWith("sample") ? 2 : 3} value={v[k] ?? ""} onChange={set(k)} maxLength={k.startsWith("sample") ? 300 : 1000}
                  aria-invalid={!!fe(k)} aria-describedby={fe(k) ? `tr-${k}-e` : `tr-${k}-h`} />
                {fe(k) ? <p className="ferr" id={`tr-${k}-e`} role="alert">{fe(k)}</p> : <span className="small muted" id={`tr-${k}-h`}>{hint}</span>}
              </div>
            ))}
            {err && !err.field && <p className="ferr" role="alert" style={{ margin: 0 }}>{err.msg}</p>}
            <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <button type="submit" className="btn lime" disabled={pending} aria-busy={pending}>{pending ? "Saving…" : "Save registration"}</button>
              {r.status !== "none" && <button type="button" className="btn ghost" onClick={() => { setOpen(false); setErr(null); }}>Cancel</button>}
            </div>
          </form>
        )}
      </div>
    </section>
  );
}
