"use client";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import { importDoNotCall, setCallingWebhookKey, submitTextingRegistration } from "../../actions";

/**
 * Console → Integrations → Calling and texting (Telnyx). Staff set the webhook public key, keep the national Do Not
 * Call list fresh (calls stop when it is older than 31 days), and submit businesses' texting registrations to the
 * carriers. Submitting costs the platform money, so the cost is shown and the business's legal name must be typed.
 */
type Reg = { tenantId: string; business: string; status: string; legalName: string; displayName: string; useCase: string; einMasked: string; note: string | null; updated: string; submitted: string | null; carrier: string | null };
/**
 * What the console's calling page shows: whether calling is live, the webhook key, the Do Not Call list, costs and
 * texting registrations to submit.
 */
export type CallingProps = {
  live: boolean; webhookKey: boolean;
  dnc: { refreshed: string | null; fresh: boolean; listed: number; areaCodes: number; days: number };
  cost: { brand: number; vetting: number; campaignSetup: number; campaignMonthly: number; tMobileOnce: number };
  registrations: Reg[];
};
const REG: Record<string, [string, string]> = { draft: ["Ready to submit", "tag lime"], rejected: ["Rejected: business to fix", "tag alert"], submitted: ["Submitted", "tag"], pending: ["With the carriers", "tag"], approved: ["Approved", "tag ok"] };
const usd = (n: number) => `$${n.toFixed(2)}`;

/**
 * Console → Calls and texts: the platform voice account's webhook key, the Do Not Call list and businesses' texting
 * registrations.
 */
export function CallingView({ live, webhookKey, dnc, cost, registrations }: CallingProps) {
  const { run, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const [key, setKey] = useState("");
  const [keyErr, setKeyErr] = useState<string | null>(null);
  const [imp, setImp] = useState({ areaCodes: "", numbers: "", source: "" });
  const [impErr, setImpErr] = useState<string | null>(null);
  const once = cost.brand + cost.vetting + cost.campaignSetup;

  async function saveKey(e: FormEvent) {
    e.preventDefault();
    setKeyErr(null);
    if (!key.trim()) { setKeyErr("Paste the public key first."); return; }
    await run(setCallingWebhookKey({ publicKey: key }), { onOk: () => setKey(""), onFail: (r) => setKeyErr(r.error) });
  }
  async function importList(e: FormEvent) {
    e.preventDefault();
    setImpErr(null);
    if (!imp.areaCodes.trim() || !imp.numbers.trim() || !imp.source.trim()) { setImpErr("Fill in the area codes, the numbers and where the list came from."); return; }
    await run(importDoNotCall(imp), { onOk: () => setImp({ areaCodes: "", numbers: "", source: "" }), onFail: (r) => setImpErr(r.error) });
  }
  const submit = (r: Reg) => ask({
    title: `Submit ${r.business}’s texting registration?`, verb: "Submit and pay", typeToConfirm: r.legalName,
    description: `This charges the platform’s voice account about ${usd(once)} now (brand ${usd(cost.brand)}, vetting ${usd(cost.vetting)}, campaign setup ${usd(cost.campaignSetup)}), then ${usd(cost.campaignMonthly)} a month, plus a one-time ${usd(cost.tMobileOnce)} carrier fee. It can’t be undone.`,
  }, () => run(submitTextingRegistration({ tenantId: r.tenantId, typed: r.legalName })));

  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb"><Link href="/console/integrations">Integrations</Link> / <Link href="/console/integrations/Telnyx">Telnyx</Link></nav>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Integrations · Telnyx</span><h1 className="display d-m">Calling and texting</h1>
        <p className="lede">The webhook key, the national Do Not Call list, and businesses’ carrier texting registrations.{live ? "" : " Telnyx is switched off: calls and texts play as demos and nothing is charged."}</p></div></div>

      <div className="stack s20">
        <section className="panel" aria-labelledby="cl-k">
          <div className="panel-h"><h2 className="h2" id="cl-k">Webhook public key</h2><span className={webhookKey ? "tag ok" : "tag alert"}>{webhookKey ? "Saved" : "Not set"}</span></div>
          <form className="pad stack" style={{ gap: 12 }} onSubmit={saveKey} noValidate>
            <span className="small muted">From the Telnyx portal: Account settings → Keys &amp; credentials → Public key. Events without a valid signature are refused.{webhookKey ? " Saving a new one replaces the old one." : ""}</span>
            <div className="field"><label htmlFor="cl-key">Public key</label>
              <input id="cl-key" className={"input" + (keyErr ? " err" : "")} autoComplete="off" spellCheck={false} maxLength={100} value={key}
                onChange={(e) => { setKey(e.target.value); if (keyErr) setKeyErr(null); }} aria-invalid={!!keyErr} aria-describedby={keyErr ? "cl-key-e" : undefined} />
              {keyErr && <p className="ferr" id="cl-key-e" role="alert">{keyErr}</p>}</div>
            <button type="submit" className="btn lime" style={{ alignSelf: "flex-start" }} disabled={pending}>Save key</button>
          </form>
        </section>

        <section className="panel" aria-labelledby="cl-d">
          <div className="panel-h"><h2 className="h2" id="cl-d">National Do Not Call list</h2>
            <span className={dnc.fresh ? "tag ok" : "tag alert"}>{dnc.refreshed ? (dnc.fresh ? `Refreshed ${dnc.refreshed}` : `Out of date (${dnc.refreshed})`) : "Never imported"}</span></div>
          <div className="pad stack" style={{ gap: 12 }}>
            <p className="small" style={{ margin: 0 }}>{dnc.listed.toLocaleString("en-US")} numbers across {dnc.areaCodes} area codes, stored as fingerprints only.{live ? ` Calls stop if the list is older than ${dnc.days} days.` : ""}</p>
            {!dnc.fresh && live && <p className="notice alert" role="note" style={{ margin: 0 }}>Calls are paused until a fresh download is imported.</p>}
            <form className="stack" style={{ gap: 12 }} onSubmit={importList} noValidate aria-label="Import Do Not Call numbers">
              <div className="field"><label htmlFor="cl-ac">Area codes in this download</label>
                <input id="cl-ac" className="input" autoComplete="off" value={imp.areaCodes} onChange={(e) => setImp({ ...imp, areaCodes: e.target.value })} aria-describedby="cl-ac-h" />
                <span className="small muted" id="cl-ac-h">Separated by commas. Their old entries are replaced.</span></div>
              <div className="field"><label htmlFor="cl-nums">Numbers</label>
                <textarea id="cl-nums" className="textarea input" rows={5} value={imp.numbers} onChange={(e) => setImp({ ...imp, numbers: e.target.value })} aria-describedby="cl-nums-h" />
                <span className="small muted" id="cl-nums-h">Paste the FTC download (10-digit numbers, one per line).</span></div>
              <div className="field"><label htmlFor="cl-src">Source</label>
                <input id="cl-src" className="input" autoComplete="off" maxLength={200} value={imp.source} onChange={(e) => setImp({ ...imp, source: e.target.value })} aria-describedby="cl-src-h" />
                <span className="small muted" id="cl-src-h">For example “FTC download 2026-12-04”.</span></div>
              {impErr && <p className="ferr" role="alert" style={{ margin: 0 }}>{impErr}</p>}
              <button type="submit" className="btn" style={{ alignSelf: "flex-start" }} disabled={pending}>{pending ? "Importing…" : "Import list"}</button>
            </form>
          </div>
        </section>

        <section className="panel" aria-labelledby="cl-r">
          <div className="panel-h"><h2 className="h2" id="cl-r">Texting registrations</h2><span className="small muted">Brand and campaign with the carriers (A2P 10DLC)</span></div>
          {registrations.length ? (
            <div className="tbl-wrap"><table className="tbl">
              <thead><tr><th>Business</th><th>Registered as</th><th>Use</th><th>Status</th><th>Updated</th><th><span className="sr-only">Action</span></th></tr></thead>
              <tbody>{registrations.map((r) => (
                <tr key={r.tenantId}>
                  <td className="nm">{r.business}<small>{r.einMasked}</small></td>
                  <td>{r.legalName}<small className="muted" style={{ display: "block" }}>texts as “{r.displayName}”</small></td>
                  <td className="small">{r.useCase}</td>
                  <td><span className={(REG[r.status] ?? ["", "tag"])[1]}>{(REG[r.status] ?? [r.status])[0]}</span>{r.carrier && <small className="muted" style={{ display: "block" }}>{r.carrier}</small>}{r.note && <small className="muted" style={{ display: "block" }}>{r.note}</small>}</td>
                  <td className="small">{r.submitted ? `Submitted ${r.submitted}` : r.updated}</td>
                  <td>{r.status === "draft" && <button type="button" className="btn sm" disabled={pending} onClick={() => submit(r)}>Submit</button>}</td>
                </tr>))}
              </tbody>
            </table></div>
          ) : <div className="panel empty" style={{ border: 0 }}><b>No registrations yet</b><span className="small muted">Owners fill theirs in under Company settings → Phone.</span></div>}
        </section>
      </div>
      {dialog}
    </>
  );
}
