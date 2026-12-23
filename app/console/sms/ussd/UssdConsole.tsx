/**
 * Console USSD (client): the price per session, the codes we hold and who each is given to, menus waiting for a code,
 * and 30 days of dials per business. The server checks every change and writes the audit entry; this file only
 * gathers the input.
 */
"use client";
import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm } from "@/components/console/FormDialog";
import type { UssdCode } from "@/products/messaging/messaging";
import { addUssdCode, assignUssdCode, removeUssdCode, setUssdPrice } from "../actions";

type Code = UssdCode & { business: string | null };
type Request = { menuId: string; tenantId: string; name: string; requestedAt: Date; business: string };
type Traffic = { tenantId: string; sessions: number; callers: number; credits: number; business: string };
const n = (x: number) => x.toLocaleString("en-GB");

/** Renders the tab. */
export function UssdConsole({ priceUcr, codes, requests, traffic, tabs }: { priceUcr: number | null; codes: Code[]; requests: Request[]; traffic: Traffic[]; tabs: ReactNode }) {
  const { run } = useRun();
  const [pricing, setPricing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [giving, setGiving] = useState<Request | null>(null);
  const [taking, setTaking] = useState<Code | null>(null);
  const free = codes.filter((c) => !c.menuId);
  const price = priceUcr === null ? null : priceUcr / 1_000_000;
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">USSD</h1>
        <p className="lede">The codes we hold with the networks, which business’s menu each one opens, and what a dial costs.</p></div>
        <div className="ph-r"><button type="button" className="btn lime" onClick={() => setAdding(true)}>Add a code</button></div></div>
      {tabs}
      <div className="kpis k3">
        <div className="kpi"><span className="eyebrow">Price per dial</span><b>{price === null ? "Not set" : `${n(price)} cr`}</b>
          <span className="delta"><button type="button" className="btn ghost sm" onClick={() => setPricing(true)}>{price === null ? "Set the price" : "Change the price"}</button></span></div>
        <div className="kpi"><span className="eyebrow">Codes free</span><b>{n(free.length)}</b><span className="delta">of {n(codes.length)} we hold</span></div>
        <div className="kpi"><span className="eyebrow">Dials (30 days)</span><b>{n(traffic.reduce((a, r) => a + r.sessions, 0))}</b><span className="delta">from {n(traffic.length)} business{traffic.length === 1 ? "" : "es"}</span></div>
      </div>
      {price === null && <p className="small">No dial is answered until a price is set: every dial says the service isn’t available.</p>}

      <section className="panel" aria-labelledby="ur-h"><div className="panel-h"><h2 className="h2" id="ur-h">Menus waiting for a code</h2></div>
        {requests.length ? <div className="list">{requests.map((r) => (
          <div className="li" key={r.menuId}><span className="grow"><b className="small">{r.business} · {r.name}</b>
            <small>Asked {new Date(r.requestedAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}</small></span>
            <button type="button" className="btn ghost sm" disabled={!free.length} onClick={() => setGiving(r)} aria-label={`Give a code to ${r.business}, ${r.name}`}>Give a code</button></div>))}</div>
          : <p className="small muted pad">Nobody is waiting. Businesses ask for a code from SMS → USSD menus.</p>}
        {requests.length > 0 && !free.length && <p className="small pad">Every code is given out. Add one we hold with the networks first.</p>}
      </section>

      <section className="panel" aria-labelledby="uc-h"><div className="panel-h"><h2 className="h2" id="uc-h">Codes</h2></div>
        {codes.length ? <div className="list">{codes.map((c) => (
          <div className="li" key={c.code}><span className="grow"><b className="small num">{c.code}</b>
            <small>{c.business ? `${c.business}${c.assignedAt ? ` since ${new Date(c.assignedAt).toLocaleDateString("en-GB", { dateStyle: "medium" })}` : ""}` : "Free"}{c.note ? ` · ${c.note}` : ""}</small></span>
            {c.menuId ? <button type="button" className="btn ghost sm" onClick={() => setTaking(c)} aria-label={`Take back ${c.code}`}>Take back</button>
              : <button type="button" className="btn ghost sm" onClick={() => run(removeUssdCode({ code: c.code }))} aria-label={`Remove ${c.code}`}>Remove</button>}</div>))}</div>
          : <div className="empty pad"><h3 className="h3">No codes yet</h3><span className="small">Add the USSD codes we hold with the networks, then give them to businesses that ask.</span>
            <button type="button" className="btn ghost" onClick={() => setAdding(true)}>Add a code</button></div>}
      </section>

      <section className="panel" aria-labelledby="ut-h"><div className="panel-h"><h2 className="h2" id="ut-h">Dials, last 30 days</h2></div>
        {traffic.length ? <div className="list">{traffic.map((r) => (
          <div className="li" key={r.tenantId}><span className="grow"><b className="small">{r.business}</b>
            <small>{n(r.sessions)} dials from {n(r.callers)} phones · {n(r.credits)} credits</small></span></div>))}</div>
          : <p className="small muted pad">No dials in the last 30 days.</p>}
      </section>

      {pricing && <FormDialog eyebrow="USSD" title="Price per dial" verb="Save price" onClose={() => setPricing(false)}
        onSubmit={() => { const f = document.getElementById("up-c") as HTMLInputElement; return runForm(run, setUssdPrice({ credits: f.value }), () => setPricing(false)); }}>
        <div className="field"><label htmlFor="up-c">Credits per dial</label>
          <input id="up-c" name="credits" className="input num" inputMode="decimal" defaultValue={price ?? ""} />
          <small className="muted">One dial, however many screens. A dial keeps the price it started with.</small></div>
      </FormDialog>}

      {adding && <FormDialog eyebrow="USSD" title="Add a code" verb="Add code" onClose={() => setAdding(false)}
        onSubmit={() => { const c = (document.getElementById("ua-c") as HTMLInputElement).value, note = (document.getElementById("ua-n") as HTMLInputElement).value;
          return runForm(run, addUssdCode({ code: c, ...(note.trim() ? { note } : {}) }), () => setAdding(false)); }}>
        <div className="field"><label htmlFor="ua-c">Code as dialled</label><input id="ua-c" name="code" className="input num" placeholder="*347*12#" maxLength={24} /></div>
        <div className="field"><label htmlFor="ua-n">Note (only staff see it)</label><input id="ua-n" name="note" className="input" maxLength={300} /></div>
      </FormDialog>}

      {giving && <FormDialog eyebrow="USSD" title={`Give a code to ${giving.business}`} verb="Give code" onClose={() => setGiving(null)}
        onSubmit={() => { const c = (document.getElementById("ug-c") as HTMLSelectElement).value;
          return runForm(run, assignUssdCode({ code: c, menuId: giving.menuId, tenantId: giving.tenantId }), () => setGiving(null)); }}>
        <p className="small">For the menu “{giving.name}”. The business switches it on once the code is given.</p>
        <div className="field"><label htmlFor="ug-c">Code</label>
          <select id="ug-c" name="code" className="select">{free.map((c) => <option key={c.code} value={c.code}>{c.code}{c.note ? ` (${c.note})` : ""}</option>)}</select></div>
      </FormDialog>}

      {taking && <FormDialog eyebrow="USSD" title={`Take back ${taking.code}`} verb="Take back code" danger onClose={() => setTaking(null)}
        onSubmit={() => runForm(run, assignUssdCode({ code: taking.code, menuId: null, tenantId: null }), () => setTaking(null))}>
        <p className="small">{taking.business} stops answering dials on this code at once, even mid-dial. Their menu and its answers stay.</p>
      </FormDialog>}
    </>
  );
}
