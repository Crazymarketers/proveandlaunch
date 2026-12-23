/**
 * The owner's spending alerts on the SMS Account page (client; BetaSMS spec phase 4a, migration 0099): tell me when my
 * balance falls below N credits, and when someone else starts a campaign over N credits. The server checks the owner
 * (sms.allocate) and the limits; this only collects the numbers.
 */
"use client";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { OwnerAlerts } from "@/products/messaging/messaging/notices";
import { setOwnerAlerts } from "../actions";
import { n } from "../format";

const whole = (v: string) => v.replace(/[^0-9]/g, "");

/** The panel and its edit dialog. */
export function AlertsPanel({ a }: { a: OwnerAlerts }) {
  const { run } = useRun();
  const [editing, setEditing] = useState(false);
  return (
    <section className="panel" aria-labelledby="al-h"><div className="panel-h"><h2 className="h2" id="al-h">Alerts</h2>
      <button type="button" className="btn ghost sm" onClick={() => setEditing(true)}>Change</button></div>
      <div className="list">
        <div className="li"><span className="grow"><b className="small">Low balance</b>
          <small>{a.lowBalanceCredits ? <>We tell you under Notices when your balance is below <span className="num">{n(a.lowBalanceCredits)}</span> credits{a.ownLowBalance ? "" : " (the standard level)"}.</> : "Off."}</small></span></div>
        <div className="li"><span className="grow"><b className="small">Big campaigns</b>
          <small>{a.campaignOverCredits ? <>We tell you when someone in your team starts a campaign expected to cost over <span className="num">{n(a.campaignOverCredits)}</span> credits.</> : "Off. Turn it on to hear about big sends by your team."}</small></span></div>
      </div>
      {editing && <AlertsDialog a={a} onClose={() => setEditing(false)} submit={(v) => runForm(run, setOwnerAlerts(v), () => setEditing(false))} />}
    </section>
  );
}

function AlertsDialog({ a, onClose, submit }: { a: OwnerAlerts; onClose: () => void; submit: (v: { lowBalanceCredits: number | null; campaignOverCredits: number | null }) => Promise<FormError> }) {
  const [standard, setStandard] = useState(!a.ownLowBalance);
  const [low, setLow] = useState(String(a.lowBalanceCredits ?? ""));
  const [big, setBig] = useState(a.campaignOverCredits ? String(a.campaignOverCredits) : "");
  return (
    <FormDialog eyebrow="Account" title="Alerts" verb="Save alerts" onClose={onClose}
      onSubmit={() => submit({ lowBalanceCredits: standard ? null : Number(low || 0), campaignOverCredits: big ? Number(big) : null })}>
      <label className="check small"><input type="checkbox" checked={standard} onChange={(e) => setStandard(e.target.checked)} /> Use the standard low-balance level{a.platformLowBalance ? ` (${n(a.platformLowBalance)} credits)` : ""}</label>
      {!standard && <div className="field"><label htmlFor="al-l">Tell me when my balance is below (credits)</label>
        <input id="al-l" name="lowBalance" className="input num" inputMode="numeric" value={low} onChange={(e) => setLow(whole(e.target.value))} />
        <small className="muted">Use 0 to turn this off.</small></div>}
      <div className="field"><label htmlFor="al-b">Tell me when someone starts a campaign over (credits)</label>
        <input id="al-b" name="bigCampaign" className="input num" inputMode="numeric" value={big} onChange={(e) => setBig(whole(e.target.value))} />
        <small className="muted">Leave empty to turn this off. Your own campaigns don’t count.</small></div>
    </FormDialog>
  );
}
