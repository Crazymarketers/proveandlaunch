/**
 * Console Wallet & promos (client): credits waiting for a second person, promo codes, wallet settings and recent
 * top-ups. The server checks every change, asks for the person's own authenticator code where money moves, and writes
 * the audit entry; this file only gathers the input.
 */
"use client";
import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FIELDS_GRID, FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { WalletConsole } from "@/platform/billing/wallet";
import { createPromo, decideCreditRequest, decideSettingsRequest, reverseTopup, saveWalletSettings, setPromoActive } from "../../actions";

const n = (x: number) => x.toLocaleString("en-GB");
const naira = (minor: number) => `₦${(minor / 100).toLocaleString("en-GB")}`;
const STATUS: Record<string, [string, string]> = { pending: ["Waiting", "warn"], paid: ["Paid", "ok"], failed: ["Not paid", "bad"], expired: ["Expired", "off"], mismatch: ["Being checked", "bad"], reversed: ["Reversed", "bad"] };

/** Renders the page. */
export function WalletConsoleView({ w, tabs }: { w: WalletConsole; tabs: ReactNode }) {
  const { run, fire } = useRun();
  const [approving, setApproving] = useState<WalletConsole["pending"][number] | null>(null);
  const [adding, setAdding] = useState(false);
  const [settings, setSettings] = useState(false);
  const [turningOn, setTurningOn] = useState<WalletConsole["promos"][number] | null>(null);
  const [approvingSettings, setApprovingSettings] = useState<WalletConsole["settingsPending"][number] | null>(null);
  const [reversing, setReversing] = useState<WalletConsole["topups"][number] | null>(null);
  const paid = w.topups.filter((t) => t.status === "paid");
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">Wallet &amp; promos</h1>
        <p className="lede">Credits waiting for a second person, promo codes, top-up limits and referrals.</p></div>
        <div className="ph-r"><button type="button" className="btn lime" onClick={() => setAdding(true)}>Add a promo</button></div></div>
      {tabs}
      <div className="kpis k4">
        <div className="kpi"><span className="eyebrow">Waiting for you</span><b>{n(w.pending.filter((p) => !p.mine).length)}</b><span className="delta">credits to approve</span></div>
        <div className="kpi"><span className="eyebrow">Live promos</span><b>{n(w.promos.filter((p) => p.active).length)}</b><span className="delta">{n(w.promos.filter((p) => p.active && p.auto).length)} automatic</span></div>
        <div className="kpi"><span className="eyebrow">Recent top-ups paid</span><b>{n(paid.length)}</b><span className="delta">{naira(paid.reduce((s, t) => s + t.amountMinor, 0))}</span></div>
        <div className="kpi"><span className="eyebrow">Payment partners</span><b>{n(w.connected.length)}</b><span className="delta">{w.connected.length ? w.connected.join(", ") : "none connected"}</span></div>
      </div>

      <section className="panel" aria-labelledby="pc-h"><div className="panel-h"><h2 className="h2" id="pc-h">Credits waiting for a second person</h2></div>
        {w.pending.length ? <div className="list">{w.pending.map((p) => <div className="li" key={p.id}><span className="grow">
          <b className="small">{n(p.amount)} {p.kind === "promo" ? "promotional " : ""}credits for {p.business}</b>
          <small>{p.whySecond === "large" ? "Over the one-person limit" : "Second credit to them within a day"} · asked by {p.mine ? "you" : p.makerName} · {p.reason}</small></span>
          {p.mine ? <button type="button" className="btn ghost sm" onClick={() => fire(decideCreditRequest({ id: p.id, decision: "cancel" }))}>Cancel</button>
            : <><button type="button" className="btn ghost sm" onClick={() => fire(decideCreditRequest({ id: p.id, decision: "refuse" }))}>Refuse</button>
              <button type="button" className="btn lime sm" onClick={() => setApproving(p)}>Approve</button></>}
        </div>)}</div> : <div className="pad small muted">Nothing waiting. Credits over {n(w.settings.secondApprovalOver)}, or a second credit to the same business within a day, wait here for someone else.</div>}
      </section>

      <section className="panel" aria-labelledby="pr-h"><div className="panel-h"><h2 className="h2" id="pr-h">Promo codes</h2></div>
        {w.promos.length ? <div className="tbl-wrap" role="region" aria-label="Promo codes" tabIndex={0}><table className="tbl"><thead><tr>
          <th>Code</th><th>Bonus</th><th className="wide-only">Rules</th><th className="r">Used</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
          {w.promos.map((p) => <tr key={p.id}><td><b className="small num">{p.code ?? "Automatic"}</b><small>{p.label}</small></td>
            <td className="small">{p.kind === "percent" ? `${p.value}% extra credits` : `${n(p.value)} credits`}</td>
            <td className="small wide-only">{p.minAmountMinor ? `From ${naira(p.minAmountMinor)} · ` : ""}once per business{p.endsAt ? ` · ends ${new Date(p.endsAt).toISOString().slice(0, 10)}` : ""}</td>
            <td className="r num">{n(p.uses)}{p.maxUses ? ` / ${n(p.maxUses)}` : ""}</td>
            <td><span className={"st " + (p.active ? "ok" : "off")}>{p.active ? "On" : "Off"}</span></td>
            <td className="acts"><button type="button" className="btn ghost sm" onClick={() => (p.active ? fire(setPromoActive({ id: p.id, active: false })) : setTurningOn(p))}>{p.active ? "Switch off" : "Switch on"}</button></td></tr>)}
        </tbody></table></div> : <section className="pad empty"><span className="small">No promos yet. A promo adds bonus credits to a top-up, once per business.</span>
          <button type="button" className="btn ghost" onClick={() => setAdding(true)}>Add a promo</button></section>}
      </section>

      <section className="panel" aria-labelledby="ws-h"><div className="panel-h"><h2 className="h2" id="ws-h">Wallet settings</h2>
        <button type="button" className="btn ghost sm" onClick={() => setSettings(true)}>Change</button></div>
        <div className="pad small">Top-ups from {naira(w.settings.minTopupMinor)} to {naira(w.settings.maxTopupMinor)}. Referrals pay {w.settings.referralPct}% of a referred business’s first top-up
          {w.settings.referralCapCredits ? `, up to ${n(w.settings.referralCapCredits)} credits` : ""}{w.settings.referralPct ? "" : " (off)"}, held {w.settings.referralHoldDays ? `${n(w.settings.referralHoldDays)} days` : "not at all"} before it’s paid. One person may add up to {n(w.settings.secondApprovalOver)} credits; more needs a second person.
          Loosening any of these waits for another staff member.</div>
        {w.settingsPending.length > 0 && <div className="list">{w.settingsPending.map((p) => <div className="li" key={p.id}><span className="grow">
          <b className="small">Change waiting: {p.loosens.length ? p.loosens.join(", ") : "no longer loosens anything"}</b>
          <small>Top-ups {naira(p.settings.minTopupMinor)} to {naira(p.settings.maxTopupMinor)} · referrals {p.settings.referralPct}% up to {n(p.settings.referralCapCredits)}, held {n(p.settings.referralHoldDays)} days · one person up to {n(p.settings.secondApprovalOver)} · asked by {p.mine ? "you" : p.makerName}{p.outOfDate ? " · out of date: the settings changed since" : p.expired ? " · expired after 7 days" : ""}</small></span>
          {p.mine ? <button type="button" className="btn ghost sm" onClick={() => fire(decideSettingsRequest({ id: p.id, decision: "cancel" }))}>Cancel</button>
            : <><button type="button" className="btn ghost sm" onClick={() => fire(decideSettingsRequest({ id: p.id, decision: "refuse" }))}>Refuse</button>
              {!p.outOfDate && !p.expired && <button type="button" className="btn lime sm" onClick={() => setApprovingSettings(p)}>Approve</button>}</>}
        </div>)}</div>}
      </section>

      <section className="panel" aria-labelledby="tp-h"><div className="panel-h"><h2 className="h2" id="tp-h">Recent top-ups</h2></div>
        {w.topups.length ? <div className="tbl-wrap" role="region" aria-label="Recent top-ups" tabIndex={0}><table className="tbl"><thead><tr><th>Business</th><th className="r">Paid</th><th className="r">Credits</th><th className="wide-only">Partner</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
          {w.topups.map((t) => <tr key={t.id}><td className="small"><b>{t.business}</b><small className="num">{t.reference} · {new Date(t.createdAt).toISOString().slice(0, 16).replace("T", " ")}</small></td>
            <td className="r num">{naira(t.amountMinor)}</td><td className="r num">{n(t.credits)}{t.bonusCredits ? ` + ${n(t.bonusCredits)}` : ""}</td>
            <td className="small wide-only">{t.gateway}</td><td><span className={"st " + STATUS[t.status][1]}>{STATUS[t.status][0]}</span></td>
            <td className="acts">{t.status === "paid" && <button type="button" className="btn ghost sm" onClick={() => setReversing(t)}>Mark reversed</button>}</td></tr>)}
        </tbody></table></div> : <div className="pad small muted">No top-ups yet.</div>}
      </section>

      {approving && <Approve p={approving} onClose={() => setApproving(null)} submit={(code) => runForm(run, decideCreditRequest({ id: approving.id, decision: "approve", code }), () => setApproving(null))} />}
      {adding && <AddPromo onClose={() => setAdding(false)} submit={(v) => runForm(run, createPromo(v), () => setAdding(false))} />}
      {turningOn && <SwitchOn label={turningOn.code ?? turningOn.label} onClose={() => setTurningOn(null)}
        submit={(authCode) => runForm(run, setPromoActive({ id: turningOn.id, active: true, authCode }), () => setTurningOn(null))} />}
      {approvingSettings && <ApproveSettings p={approvingSettings} onClose={() => setApprovingSettings(null)}
        submit={(code) => runForm(run, decideSettingsRequest({ id: approvingSettings.id, decision: "approve", code }), () => setApprovingSettings(null))} />}
      {reversing && <Reverse t={reversing} onClose={() => setReversing(null)} submit={(v) => runForm(run, reverseTopup({ reference: reversing.reference, ...v }), () => setReversing(null))} />}
      {settings && <Settings s={w.settings} onClose={() => setSettings(false)} submit={(v) => runForm(run, saveWalletSettings(v), () => setSettings(false))} />}
    </>
  );
}

const CODE_ERROR = { error: "Enter the 6-digit code your authenticator app shows now.", field: "code" };

/** The authenticator code box every money change asks for (finding S-248). */
function CodeField({ id, value, set }: { id: string; value: string; set: (v: string) => void }) {
  return (
    <div className="field"><label htmlFor={id}>Code from your authenticator app</label>
      <input id={id} name="code" className="input num" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={value} onChange={(e) => set(e.target.value.replace(/[^0-9]/g, ""))} /></div>
  );
}

/** Switching a promo back on gives credits away again, so it asks for the code; switching off never does. */
function SwitchOn({ label, onClose, submit }: { label: string; onClose: () => void; submit: (code: string) => Promise<FormError> }) {
  const [code, setCode] = useState("");
  return (
    <FormDialog eyebrow="Wallet & promos" title={`Switch ${label} back on?`} verb="Switch on" onClose={onClose}
      onSubmit={() => (/^\d{6}$/.test(code) ? submit(code) : Promise.resolve(CODE_ERROR))}>
      <p className="small">Businesses that haven’t used it yet can use it again.</p>
      <CodeField id="so-c" value={code} set={setCode} />
    </FormDialog>
  );
}

function Approve({ p, onClose, submit }: { p: WalletConsole["pending"][number]; onClose: () => void; submit: (code: string) => Promise<FormError> }) {
  const [code, setCode] = useState("");
  return (
    <FormDialog eyebrow={p.business} title={`Approve ${n(p.amount)} credits?`} verb="Approve credits" onClose={onClose}
      onSubmit={() => (/^\d{6}$/.test(code) ? submit(code) : Promise.resolve({ error: "Enter the 6-digit code your authenticator app shows now.", field: "code" }))}>
      <p className="small">Asked by {p.makerName}: {p.reason}. The credits go to {p.business} straight away and the audit log names you both.</p>
      <div className="field"><label htmlFor="ap-c">Code from your authenticator app</label>
        <input id="ap-c" name="code" className="input num" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} autoFocus onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, ""))} /></div>
    </FormDialog>
  );
}

/** The second person on a settings change that loosens a limit (S-253): their own code, then it applies. */
function ApproveSettings({ p, onClose, submit }: { p: WalletConsole["settingsPending"][number]; onClose: () => void; submit: (code: string) => Promise<FormError> }) {
  const [code, setCode] = useState("");
  return (
    <FormDialog eyebrow="Wallet settings" title="Approve this settings change?" verb="Approve change" onClose={onClose}
      onSubmit={() => (/^\d{6}$/.test(code) ? submit(code) : Promise.resolve(CODE_ERROR))}>
      <p className="small">Asked by {p.makerName}. It allows {p.loosens.join(", ") || "nothing looser than now"}. It applies straight away and the audit log names you both.</p>
      <CodeField id="as-c" value={code} set={setCode} />
    </FormDialog>
  );
}

/** Marking a paid top-up reversed takes its credits and referral reward back, so it asks for a reason, the name and the code. */
function Reverse({ t, onClose, submit }: { t: WalletConsole["topups"][number]; onClose: () => void; submit: (v: { reason: string; typed: string; code: string }) => Promise<FormError> }) {
  const [reason, setReason] = useState("");
  const [typed, setTyped] = useState("");
  const [code, setCode] = useState("");
  return (
    <FormDialog eyebrow={t.business} title="Mark this payment reversed?" verb="Mark reversed" onClose={onClose}
      onSubmit={() => (!/^\d{6}$/.test(code) ? Promise.resolve(CODE_ERROR) : submit({ reason: reason.trim(), typed, code }))}>
      <p className="small">Use this when the payment partner tells us the money went back (a chargeback or refund). {n(t.credits + t.bonusCredits)} credits are taken back from {t.business}, even if that leaves them below zero, and a referral reward this payment earned is cancelled or taken back.</p>
      <div className="field"><label htmlFor="rv-r">Why</label><input id="rv-r" name="reason" className="input" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} autoFocus /></div>
      <div className="field"><label htmlFor="rv-t">Type “{t.business}” to confirm</label><input id="rv-t" name="typed" className="input" value={typed} onChange={(e) => setTyped(e.target.value)} /></div>
      <CodeField id="rv-c" value={code} set={setCode} />
    </FormDialog>
  );
}

function AddPromo({ onClose, submit }: { onClose: () => void; submit: (v: Parameters<typeof createPromo>[0]) => Promise<FormError> }) {
  const [code, setCode] = useState("");
  const [label, setLabel] = useState("");
  const [kind, setKind] = useState<"percent" | "credits">("percent");
  const [value, setValue] = useState("");
  const [min, setMin] = useState("");
  const [maxUses, setMaxUses] = useState("");
  const [auto, setAuto] = useState(false);
  const [ends, setEnds] = useState("");
  const [authCode, setAuthCode] = useState("");
  const go = () => !/^\d{6}$/.test(authCode) ? Promise.resolve(CODE_ERROR) : submit({ authCode, code: auto && !code.trim() ? null : code.trim(), label: label.trim(), kind, value: Number(value) || 0, currency: "NGN",
    minAmountMinor: (Number(min) || 0) * 100, maxUses: maxUses ? Number(maxUses) : null, auto, startsAt: new Date(), endsAt: ends ? new Date(`${ends}T23:59:59Z`) : null });
  return (
    <FormDialog eyebrow="Wallet & promos" title="Add a promo" verb="Add promo" wide onClose={onClose} onSubmit={go}>
      <div style={FIELDS_GRID}>
        <div className="field"><label htmlFor="pm-l">Name</label><input id="pm-l" name="label" className="input" maxLength={80} value={label} onChange={(e) => setLabel(e.target.value)} autoFocus /></div>
        <div className="field"><label htmlFor="pm-c">Code{auto ? " (optional)" : ""}</label><input id="pm-c" name="code" className="input num" maxLength={24} value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} /></div>
        <div className="field"><label htmlFor="pm-k">Bonus</label><select id="pm-k" className="select" value={kind} onChange={(e) => setKind(e.target.value as "percent" | "credits")}>
          <option value="percent">Percent extra credits</option><option value="credits">Fixed credits</option></select></div>
        <div className="field"><label htmlFor="pm-v">{kind === "percent" ? "Percent" : "Credits"}</label><input id="pm-v" name="value" className="input num" inputMode="numeric" value={value} onChange={(e) => setValue(e.target.value.replace(/[^0-9]/g, ""))} /></div>
        <div className="field"><label htmlFor="pm-m">Smallest top-up (₦, optional)</label><input id="pm-m" name="minAmountMinor" className="input num" inputMode="numeric" value={min} onChange={(e) => setMin(e.target.value.replace(/[^0-9]/g, ""))} /></div>
        <div className="field"><label htmlFor="pm-u">Uses in total (optional)</label><input id="pm-u" name="maxUses" className="input num" inputMode="numeric" value={maxUses} onChange={(e) => setMaxUses(e.target.value.replace(/[^0-9]/g, ""))} /></div>
        <div className="field"><label htmlFor="pm-e">Ends (optional)</label><input id="pm-e" name="endsAt" type="date" className="input" value={ends} onChange={(e) => setEnds(e.target.value)} /></div>
      </div>
      <label className="check small"><input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> Apply automatically to every top-up that qualifies, without a code</label>
      <p className="small muted">Each business can use a promo once. When two apply, the bigger bonus wins.</p>
      <CodeField id="pm-a" value={authCode} set={setAuthCode} />
    </FormDialog>
  );
}

function Settings({ s, onClose, submit }: { s: WalletConsole["settings"]; onClose: () => void; submit: (v: Parameters<typeof saveWalletSettings>[0]) => Promise<FormError> }) {
  const [min, setMin] = useState(String(s.minTopupMinor / 100));
  const [max, setMax] = useState(String(s.maxTopupMinor / 100));
  const [pct, setPct] = useState(String(s.referralPct));
  const [cap, setCap] = useState(String(s.referralCapCredits));
  const [second, setSecond] = useState(String(s.secondApprovalOver));
  const [hold, setHold] = useState(String(s.referralHoldDays));
  const [code, setCode] = useState("");
  const num = (v: string) => Number(v.replace(/[^0-9.]/g, "")) || 0;
  return (
    <FormDialog eyebrow="Wallet & promos" title="Wallet settings" verb="Save settings" wide onClose={onClose}
      onSubmit={() => !/^\d{6}$/.test(code) ? Promise.resolve(CODE_ERROR) : submit({ code, minTopupMinor: Math.round(num(min) * 100), maxTopupMinor: Math.round(num(max) * 100), referralPct: num(pct), referralCapCredits: Math.round(num(cap)), secondApprovalOver: Math.round(num(second)), referralHoldDays: Math.round(num(hold)) })}>
      <div style={FIELDS_GRID}>
        <div className="field"><label htmlFor="ws-a">Smallest top-up (₦)</label><input id="ws-a" name="minTopupMinor" className="input num" inputMode="numeric" value={min} onChange={(e) => setMin(e.target.value)} /></div>
        <div className="field"><label htmlFor="ws-b">Largest top-up (₦)</label><input id="ws-b" name="maxTopupMinor" className="input num" inputMode="numeric" value={max} onChange={(e) => setMax(e.target.value)} /></div>
        <div className="field"><label htmlFor="ws-c">Referral share (%)</label><input id="ws-c" name="referralPct" className="input num" inputMode="decimal" value={pct} onChange={(e) => setPct(e.target.value)} /><small className="muted">0 switches referral rewards off.</small></div>
        <div className="field"><label htmlFor="ws-d">Referral cap (credits)</label><input id="ws-d" name="referralCapCredits" className="input num" inputMode="numeric" value={cap} onChange={(e) => setCap(e.target.value)} /><small className="muted">Most one referral can earn. Needed when the share is above 0.</small></div>
        <div className="field"><label htmlFor="ws-g">Hold a referral reward for (days)</label><input id="ws-g" name="referralHoldDays" className="input num" inputMode="numeric" value={hold} onChange={(e) => setHold(e.target.value)} /><small className="muted">Paid after this, if the payment wasn’t reversed. 0 pays at once.</small></div>
        <div className="field"><label htmlFor="ws-e">One person may add up to (credits)</label><input id="ws-e" name="secondApprovalOver" className="input num" inputMode="numeric" value={second} onChange={(e) => setSecond(e.target.value)} /><small className="muted">More, or a second credit to a business within a day, waits for someone else.</small></div>
      </div>
      <p className="small muted">Tightening applies at once. Loosening anything (larger or smaller top-ups, a bigger referral share or cap, a shorter hold, more for one person) waits for another staff member to approve it.</p>
      <CodeField id="ws-f" value={code} set={setCode} />
    </FormDialog>
  );
}
