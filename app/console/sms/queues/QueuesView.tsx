/**
 * Console queues and speed (client): the queue figures, campaigns sending or paused in every business with pause,
 * resume, stop and a speed ceiling, each business's campaign limits, and the gateway-wide rules. Every change needs a
 * reason (pause, stop, ceiling) or shows the old value next to the new one, and every one is checked and audited on
 * the server; hiding a button here is never the control.
 */
"use client";
import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FIELDS_GRID, FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { BusinessLimits, PlatformCampaign } from "@/products/messaging/messaging";
import { platformCampaignState, setCampaignCap, setCampaignLimits, setDemotionSettings, setFailureAlertSettings, setResendSettings } from "../actions";
import { ago, CLASS_LABEL, n, pct } from "../format";

type Resend = { enabled: boolean; maxPerHour: number };
type Alerts = { enabled: boolean; windowMinutes: number; minAnswered: number; failedPct: number };
type Demotion = { enabled: boolean; barPct: number; minAnswered: number; windowHours: number };
const DEPT: Record<string, string> = { owner: "Owner", marketing: "Marketing", sales: "Sales", research: "Research", front_desk: "Front desk" };
const REASON: Record<string, string> = { no_credit: "out of credit", not_allowed: "sender not allowed", review: "held for review", by_platform: "by us", by_business: "by the business" };
// Limits are set numbers, not live counts, so they are shown in full (n() stops at a million for queue counts).
const full = (v: number) => v.toLocaleString("en-GB");
const int = (s: string) => (/^\d+$/.test(s.trim()) ? Number(s.trim()) : NaN);

/** Renders the queues page. */
export function QueuesView({ overview, campaigns, limits, businesses, resend, alerts, demotion, tabs }: {
  overview: { waiting: number; held: number; oldestWaiting: Date | null; acceptedLastHour: number };
  campaigns: PlatformCampaign[]; limits: BusinessLimits[]; businesses: { id: string; name: string }[];
  resend: Resend; alerts: Alerts; demotion: Demotion; tabs: ReactNode;
}) {
  const { run } = useRun();
  const name = new Map(businesses.map((b) => [b.id, b.name]));
  const biz = (id: string) => name.get(id) ?? "A business without SMS";
  const [state, setState] = useState<{ c: PlatformCampaign; action: "pause" | "resume" | "stop" } | null>(null);
  const [cap, setCap] = useState<PlatformCampaign | null>(null);
  const [lim, setLim] = useState<BusinessLimits | null>(null);
  const [rule, setRule] = useState<"resend" | "alerts" | "demotion" | null>(null);
  const running = campaigns.filter((c) => c.status === "running").length;
  const speed = (c: PlatformCampaign) => (c.capPerMinute ? Math.min(c.capPerMinute, c.perMinute) : c.perMinute);
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">Queues &amp; speed</h1>
        <p className="lede">What is waiting to go, how fast each business may send, and the rules that keep traffic moving.</p></div></div>
      {tabs}
      <div className="kpis k4">
        <div className="kpi"><span className="eyebrow">Waiting to go</span><b>{n(overview.waiting)}</b><span className="delta">{overview.oldestWaiting ? `oldest due ${ago(overview.oldestWaiting)}` : "nothing overdue"}</span></div>
        <div className="kpi"><span className="eyebrow">Held for review</span><b>{n(overview.held)}</b><span className={"delta" + (overview.held ? " down" : "")}>{overview.held ? "a content or sender rule stopped them" : "none"}</span></div>
        <div className="kpi"><span className="eyebrow">Accepted (last hour)</span><b>{n(overview.acceptedLastHour)}</b><span className="delta">from every business</span></div>
        <div className="kpi"><span className="eyebrow">Campaigns</span><b>{running}</b><span className="delta">sending · {campaigns.length - running} paused</span></div>
      </div>

      <section className="panel" aria-labelledby="q-c"><div className="panel-h"><h2 className="h2" id="q-c">Campaigns sending or paused</h2><span className="small muted">paused first</span></div>
        {campaigns.length ? <div className="list">{campaigns.map((c) => (
          <div className="li" key={c.id} style={{ flexWrap: "wrap" }}><span className="grow"><b className="small">{c.name} · {biz(c.tenantId)}</b>
            <small>{DEPT[c.department] ?? c.department} department · {CLASS_LABEL[c.class] ?? c.class} messages · from <span className="num">{c.sender}</span> · {n(c.accepted)} of {n(c.recipients)} sent ({pct(c.accepted, c.recipients)}){c.refused ? ` · ${n(c.refused)} refused` : ""}</small>
            <small>{n(speed(c))} a minute{c.capPerMinute ? ` (our ceiling; the business asked ${n(c.perMinute)})` : ""}{c.startedAt ? ` · started ${ago(c.startedAt)}` : ""}{c.status === "paused" ? ` · paused${c.statusReason ? `: ${REASON[c.statusReason] ?? c.statusReason}` : ""}` : ""}</small></span>
            <span className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <span className={"st " + (c.status === "running" ? "ok" : "warn")}>{c.status === "running" ? "Sending" : "Paused"}</span>
              <button type="button" className="btn ghost sm" onClick={() => setCap(c)} aria-label={`Set the speed of ${c.name}`}>Set speed</button>
              <button type="button" className="btn ghost sm" onClick={() => setState({ c, action: c.status === "running" ? "pause" : "resume" })} aria-label={`${c.status === "running" ? "Pause" : "Resume"} ${c.name}`}>{c.status === "running" ? "Pause" : "Resume"}</button>
              <button type="button" className="btn ghost sm" onClick={() => setState({ c, action: "stop" })} aria-label={`Stop ${c.name}`}>Stop</button>
            </span></div>))}</div>
          : <div className="empty"><b className="h2">Nothing sending</b><span className="small">Campaigns from every business show here while they send or are paused. API and SMPP traffic goes straight to the queue.</span></div>}
      </section>

      <section className="panel" aria-labelledby="q-l"><div className="panel-h"><h2 className="h2" id="q-l">Limits per business</h2><span className="small muted">for campaigns from the web app</span></div>
        {limits.length ? <>
          <div className="tbl-wrap wide-only" role="region" aria-labelledby="q-l" tabIndex={0}><table className="tbl"><thead><tr><th>Business</th><th className="r">Top speed</th><th className="r">Sending at once</th><th className="r">Drafts</th><th className="r">Numbers waiting</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
            {limits.map((l) => <tr key={l.tenantId}><td className="nm">{biz(l.tenantId)}{!l.custom && <small className="muted">platform defaults</small>}</td>
              <td className="r num">{full(l.perMinute)}/min</td><td className="r num">{l.maxRunning}</td><td className="r num">{l.maxDrafts}</td><td className="r num">{full(l.maxWaiting)}</td>
              <td className="acts"><button type="button" className="btn ghost sm" onClick={() => setLim(l)} aria-label={`Change the limits for ${biz(l.tenantId)}`}>Change</button></td></tr>)}
          </tbody></table></div>
          <div className="narrow-only list">{limits.map((l) => <div className="li" key={l.tenantId}><span className="grow"><b className="small">{biz(l.tenantId)}</b>
            <small>{full(l.perMinute)}/min · {l.maxRunning} at once · {l.maxDrafts} drafts · {full(l.maxWaiting)} waiting{l.custom ? "" : " · defaults"}</small></span>
            <button type="button" className="btn ghost sm" onClick={() => setLim(l)} aria-label={`Change the limits for ${biz(l.tenantId)}`}>Change</button></div>)}</div>
        </> : <div className="empty"><b className="h2">No business has SMS yet</b><span className="small">Turn the SMS add-on on for a business under Businesses; its limits show here.</span></div>}
      </section>

      <section className="panel" aria-labelledby="q-r"><div className="panel-h"><h2 className="h2" id="q-r">Gateway rules</h2></div>
        <div className="list">
          <div className="li"><span className="grow"><b className="small">Re-send quiet messages once</b><small>{resend.enabled ? `On · at most ${n(resend.maxPerHour)} an hour · one-time codes and transactional only, through another partner` : "Off · a quiet message waits for its own partner’s report"}</small></span>
            <button type="button" className="btn ghost sm" onClick={() => setRule("resend")}>Change</button></div>
          <div className="li"><span className="grow"><b className="small">Alert when a route fails</b><small>{alerts.enabled ? `On · ${alerts.failedPct}% or more failing over ${alerts.windowMinutes} minutes, judged on at least ${n(alerts.minAnswered)} messages` : "Off · no alert when a route starts failing"}</small></span>
            <button type="button" className="btn ghost sm" onClick={() => setRule("alerts")}>Change</button></div>
          <div className="li"><span className="grow"><b className="small">Move weak partners back</b><small>{demotion.enabled ? `On · a partner delivering under ${demotion.barPct}% over ${demotion.windowHours} hours (at least ${n(demotion.minAnswered)} messages) goes after the others on its routes` : "Off · partners keep their place whatever they deliver"}</small></span>
            <button type="button" className="btn ghost sm" onClick={() => setRule("demotion")}>Change</button></div>
        </div>
      </section>

      {state && <StateDialog c={state.c} action={state.action} biz={biz(state.c.tenantId)} onClose={() => setState(null)}
        submit={(reason) => runForm(run, platformCampaignState({ campaignId: state.c.id, action: state.action, reason }), () => setState(null))} />}
      {cap && <CapDialog c={cap} biz={biz(cap.tenantId)} onClose={() => setCap(null)}
        submit={(i) => runForm(run, setCampaignCap({ campaignId: cap.id, ...i }), () => setCap(null))} />}
      {lim && <LimitsDialog l={lim} biz={biz(lim.tenantId)} onClose={() => setLim(null)}
        submit={(i) => runForm(run, setCampaignLimits({ tenantId: lim.tenantId, ...i }), () => setLim(null))} />}
      {rule === "resend" && <NumbersDialog title="Re-send quiet messages once" on={resend.enabled} onLabel="Re-send quiet one-time codes and transactional messages through another partner"
        fields={[["maxPerHour", "Most re-sends an hour", resend.maxPerHour]]} onClose={() => setRule(null)}
        submit={(on, v) => runForm(run, setResendSettings({ enabled: on, maxPerHour: v.maxPerHour }), () => setRule(null))} />}
      {rule === "alerts" && <NumbersDialog title="Alert when a route fails" on={alerts.enabled} onLabel="Raise an alert when a route fails over the bar"
        fields={[["failedPct", "Failing (percent)", alerts.failedPct], ["windowMinutes", "Over (minutes)", alerts.windowMinutes], ["minAnswered", "Judged on at least (messages)", alerts.minAnswered]]}
        onClose={() => setRule(null)} submit={(on, v) => runForm(run, setFailureAlertSettings({ enabled: on, ...v }), () => setRule(null))} />}
      {rule === "demotion" && <NumbersDialog title="Move weak partners back" on={demotion.enabled} onLabel="Move a partner after the others when it delivers under the bar"
        fields={[["barPct", "Delivering under (percent)", demotion.barPct], ["windowHours", "Over (hours)", demotion.windowHours], ["minAnswered", "Judged on at least (messages)", demotion.minAnswered]]}
        onClose={() => setRule(null)} submit={(on, v) => runForm(run, setDemotionSettings({ enabled: on, ...v }), () => setRule(null))} />}
    </>
  );
}

function StateDialog({ c, action, biz, onClose, submit }: { c: PlatformCampaign; action: "pause" | "resume" | "stop"; biz: string; onClose: () => void; submit: (reason: string) => Promise<FormError> }) {
  const [reason, setReason] = useState("");
  const verb = action === "pause" ? "Pause campaign" : action === "resume" ? "Resume campaign" : "Stop campaign";
  return (
    <FormDialog eyebrow={biz} title={`${verb.split(" ")[0]} ${c.name}?`} verb={verb} danger={action === "stop"} onClose={onClose}
      onSubmit={async () => (reason.trim() ? submit(reason.trim()) : "Say why, so the business can be told.")}>
      <p className="small">{action === "pause" ? "Nothing more goes out until it is resumed. The business can’t resume a campaign we paused." : action === "resume"
        ? (c.statusReason === "review" ? "Its messages go out without being held one by one: resuming counts as the review." : "Sending carries on from where it stopped, at its usual speed.")
        : "Numbers not yet sent are dropped and not charged. A stopped campaign can’t be started again."}</p>
      <div className="field"><label htmlFor="qs-r">Why (the business is told, and it goes in the audit log)</label><input id="qs-r" name="reason" className="input" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} /></div>
    </FormDialog>
  );
}

function CapDialog({ c, biz, onClose, submit }: { c: PlatformCampaign; biz: string; onClose: () => void; submit: (i: { cap: number | null; reason: string }) => Promise<FormError> }) {
  const [lift, setLift] = useState(false);
  const [cap, setCapV] = useState(String(c.capPerMinute ?? Math.min(c.perMinute, 600)));
  const [reason, setReason] = useState("");
  const go = async () => {
    const v = int(cap);
    if (!lift && !(v >= 1 && v <= 60000)) return { error: "Use 1 to 60,000 a minute.", field: "cap" };
    if (!reason.trim()) return { error: "Say why, so the business can be told.", field: "reason" };
    return submit({ cap: lift ? null : v, reason: reason.trim() });
  };
  return (
    <FormDialog eyebrow={biz} title={`Set the speed of ${c.name}`} verb={lift ? "Lift ceiling" : "Set ceiling"} onClose={onClose} onSubmit={go}>
      <p className="small">The business asked for {n(c.perMinute)} a minute. The gateway sends at the lower of that and your ceiling, without pausing.</p>
      {c.capPerMinute && <label className="check small"><input type="checkbox" checked={lift} onChange={(e) => setLift(e.target.checked)} /> Lift our ceiling</label>}
      {!lift && <div className="field"><label htmlFor="qc-c">Most messages a minute</label><input id="qc-c" name="cap" className="input num" inputMode="numeric" value={cap} onChange={(e) => setCapV(e.target.value)} /></div>}
      <div className="field"><label htmlFor="qc-r">Why (saved in the audit log)</label><input id="qc-r" name="reason" className="input" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} /></div>
    </FormDialog>
  );
}

function LimitsDialog({ l, biz, onClose, submit }: { l: BusinessLimits; biz: string; onClose: () => void;
  submit: (i: { perMinute: number; maxRunning: number; maxDrafts: number; maxWaiting: number }) => Promise<FormError> }) {
  const [f, setF] = useState({ perMinute: String(l.perMinute), maxRunning: String(l.maxRunning), maxDrafts: String(l.maxDrafts), maxWaiting: String(l.maxWaiting) });
  const rows: [keyof typeof f, string, number, number][] = [["perMinute", "Top speed (a minute)", 1, 60000], ["maxRunning", "Campaigns sending at once", 0, 100],
    ["maxDrafts", "Drafts kept", 0, 1000], ["maxWaiting", "Numbers waiting across campaigns", 0, 50_000_000]];
  const go = async () => {
    for (const [k, label, min, max] of rows) { const v = int(f[k]); if (!(v >= min && v <= max)) return { error: `${label}: use ${n(min)} to ${n(max)}.`, field: k }; }
    return submit({ perMinute: int(f.perMinute), maxRunning: int(f.maxRunning), maxDrafts: int(f.maxDrafts), maxWaiting: int(f.maxWaiting) });
  };
  return (
    <FormDialog eyebrow={biz} title="Campaign limits" verb="Save limits" onClose={onClose} onSubmit={go} wide>
      <div style={FIELDS_GRID}>{rows.map(([k, label]) => <div className="field" key={k}><label htmlFor={`ql-${k}`}>{label}</label>
        <input id={`ql-${k}`} name={k} className="input num" inputMode="numeric" value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} /></div>)}</div>
      <p className="small muted">Applies to the business’s next campaign start or resume. API and SMPP speed is set per key and login on the SMPP &amp; HTTP tab.</p>
    </FormDialog>
  );
}

function NumbersDialog<K extends string>({ title, on, onLabel, fields, onClose, submit }: { title: string; on: boolean; onLabel: string;
  fields: [K, string, number][]; onClose: () => void; submit: (on: boolean, v: Record<K, number>) => Promise<FormError> }) {
  const [enabled, setEnabled] = useState(on);
  const [v, setV] = useState<Record<K, string>>(Object.fromEntries(fields.map(([k, , x]) => [k, String(x)])) as Record<K, string>);
  const go = async () => {
    const out = {} as Record<K, number>;
    for (const [k, label] of fields) { const x = int(v[k]); if (Number.isNaN(x)) return { error: `${label}: use a whole number.`, field: k }; out[k] = x; }
    return submit(enabled, out);
  };
  return (
    <FormDialog eyebrow="Gateway rules" title={title} verb="Save rule" onClose={onClose} onSubmit={go}>
      <label className="check small"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> {onLabel}</label>
      <div style={FIELDS_GRID}>{fields.map(([k, label]) => <div className="field" key={k}><label htmlFor={`qn-${k}`}>{label}</label>
        <input id={`qn-${k}`} name={k} className="input num" inputMode="numeric" value={v[k]} onChange={(e) => setV({ ...v, [k]: e.target.value })} /></div>)}</div>
      <p className="small muted">The old and new values go in the audit log.</p>
    </FormDialog>
  );
}
