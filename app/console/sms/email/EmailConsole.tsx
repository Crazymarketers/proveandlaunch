/**
 * Console email newsletters (client): the price per email, From addresses to decide, and 30 days of newsletters per
 * business. The server checks every change and writes the audit entry; this file only gathers the input.
 */
"use client";
import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm } from "@/components/console/FormDialog";
import type { EmailSender } from "@/modules/messaging";
import { decideEmailSender, setEmailPrice } from "../actions";

type Sender = EmailSender & { tenantId: string; business: string };
type Traffic = { tenantId: string; name: string; newsletters: number; sent: number; opened: number; credits: number };
const n = (x: number) => x.toLocaleString("en-GB");
const WORD: Record<Sender["status"], [string, string]> = { pending: ["Waiting", "warn"], approved: ["Approved", "ok"], refused: ["Refused", "off"] };

/** Renders the tab. */
export function EmailConsole({ priceUcr, senders, traffic, tabs }: { priceUcr: number | null; senders: Sender[]; traffic: Traffic[]; tabs: ReactNode }) {
  const { run } = useRun();
  const [pricing, setPricing] = useState(false);
  const [deciding, setDeciding] = useState<{ s: Sender; approve: boolean } | null>(null);
  const waiting = senders.filter((s) => s.status === "pending").length;
  const sent = traffic.reduce((a, r) => a + r.sent, 0), opened = traffic.reduce((a, r) => a + r.opened, 0);
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">Email newsletters</h1>
        <p className="lede">The price per email, and the From addresses businesses send from. Approve an address only once its domain is set up with the email partner.</p></div>
        <div className="ph-r"><button type="button" className="btn lime" onClick={() => setPricing(true)}>{priceUcr === null ? "Set the price" : "Change the price"}</button></div></div>
      {tabs}
      <div className="kpis k4">
        <div className="kpi"><span className="eyebrow">Price per email</span><b>{priceUcr === null ? "—" : (priceUcr / 1_000_000).toLocaleString("en-GB", { maximumFractionDigits: 4 })}</b><span className="delta">{priceUcr === null ? "not set: nobody can send" : "credits"}</span></div>
        <div className="kpi"><span className="eyebrow">Addresses waiting</span><b>{n(waiting)}</b><span className="delta">to decide</span></div>
        <div className="kpi"><span className="eyebrow">Emails (30 days)</span><b>{n(sent)}</b><span className="delta">from {n(traffic.length)} business{traffic.length === 1 ? "" : "es"}</span></div>
        <div className="kpi"><span className="eyebrow">Opened (30 days)</span><b>{sent ? `${((opened / sent) * 100).toFixed(1)}%` : "—"}</b><span className="delta">a guide only</span></div>
      </div>

      <section className="panel" aria-labelledby="es-h"><div className="panel-h"><h2 className="h2" id="es-h">From addresses</h2></div>
        {senders.length ? <div className="list">{senders.map((s) => (
          <div className="li" key={s.id}><span className="grow"><b className="small">{s.fromName} &lt;{s.fromEmail}&gt;</b>
            <small>{s.business} · {s.postalAddress}{s.note ? ` · ${s.note}` : ""}</small></span>
            <span className={"st " + WORD[s.status][1]}>{WORD[s.status][0]}</span>
            {s.status !== "approved" && <button type="button" className="btn ghost sm" onClick={() => setDeciding({ s, approve: true })} aria-label={`Approve ${s.fromEmail}`}>Approve</button>}
            {s.status !== "refused" && <button type="button" className="btn ghost sm" onClick={() => setDeciding({ s, approve: false })} aria-label={`Refuse ${s.fromEmail}`}>Refuse</button>}
          </div>))}</div>
          : <p className="small muted pad">No business has asked for a From address yet.</p>}
      </section>

      <section className="panel" aria-labelledby="et-h"><div className="panel-h"><h2 className="h2" id="et-h">Newsletters, last 30 days</h2></div>
        {traffic.length ? <div className="tbl-wrap" role="region" aria-labelledby="et-h" tabIndex={0}><table className="tbl"><thead><tr>
          <th>Business</th><th className="r">Newsletters</th><th className="r">Emails sent</th><th className="r">Opened</th><th className="r">Credits</th></tr></thead><tbody>
          {traffic.map((r) => <tr key={r.tenantId}><td>{r.name}</td><td className="r num">{n(r.newsletters)}</td><td className="r num">{n(r.sent)}</td><td className="r num">{n(r.opened)}</td><td className="r num">{n(r.credits)}</td></tr>)}
        </tbody></table></div> : <p className="small muted pad">No business has sent a newsletter in the last 30 days.</p>}
      </section>

      {pricing && <PriceDialog priceUcr={priceUcr} onClose={() => setPricing(false)} submit={(credits) => runForm(run, setEmailPrice({ credits }), () => setPricing(false))} />}
      {deciding && <DecideDialog {...deciding} onClose={() => setDeciding(null)}
        submit={(note) => runForm(run, decideEmailSender({ id: deciding.s.id, approve: deciding.approve, ...(note ? { note } : {}) }), () => setDeciding(null))} />}
    </>
  );
}

function PriceDialog({ priceUcr, onClose, submit }: { priceUcr: number | null; onClose: () => void; submit: (credits: number) => ReturnType<typeof runForm> }) {
  const [credits, setCredits] = useState(priceUcr === null ? "" : String(priceUcr / 1_000_000));
  return (
    <FormDialog eyebrow="Email newsletters" title="Price per email" verb="Save price" onClose={onClose} onSubmit={() => submit(Number(credits))}>
      <div className="field"><label htmlFor="ep-c">Credits per email</label>
        <input id="ep-c" name="credits" className="input num" inputMode="decimal" value={credits} onChange={(e) => setCredits(e.target.value)} autoFocus />
        <small className="muted">Newsletters started from now use it; ones already started keep theirs.</small></div>
    </FormDialog>
  );
}

function DecideDialog({ s, approve, onClose, submit }: { s: Sender; approve: boolean; onClose: () => void; submit: (note: string) => ReturnType<typeof runForm> }) {
  const [note, setNote] = useState("");
  return (
    <FormDialog eyebrow={s.business} title={`${approve ? "Approve" : "Refuse"} ${s.fromEmail}?`} verb={approve ? "Approve address" : "Refuse address"} danger={!approve} onClose={onClose} onSubmit={() => submit(note.trim())}>
      <p className="small">{approve ? "Only approve once the domain’s sending records (SPF, DKIM and DMARC) are set up with the email partner, or emails will land in spam." : "Newsletters already started from it stop sending."}</p>
      <div className="field"><label htmlFor="dd-n">Note the business sees {approve ? "(optional)" : ""}</label>
        <input id="dd-n" name="note" className="input" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} autoFocus /></div>
    </FormDialog>
  );
}
