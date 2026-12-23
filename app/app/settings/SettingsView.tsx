/**
 * The owner's Company settings screen body (`/app/settings`), one tab at a time. Data arrives shaped on the
 * server; every change goes through a server action that checks the permission again.
 */
"use client";
import { useRef, useState, type KeyboardEvent } from "react";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import { useToast } from "@/components/ui/Toast";
import * as A from "../actions";
import { ConnectionsTab, type ConnectionView } from "./ConnectionsTab";
import { PhoneTab, type PhoneView } from "./PhoneTab";
import { SupportAccessPanel, type SupportRow } from "./SupportAccessPanel";
import { PaymentsTab, type PaymentsView } from "./PaymentsTab";
import { BrandedAppPanel, type BrandedAppView } from "./BrandedAppPanel";
import { TwoStepOff } from "@/components/ui/TwoStepOff";
import { twoStepDetail, type TwoStepView } from "@/components/ui/two-step-label";
import { LogoField, LOGO_MAX_KB } from "./LogoField";

type V = { name: string; website: string; industry: string; logo: string; accent: string; allowedDomain: string; signOutAfter: string; keepRecordings: string };
type Tab = "p" | "b" | "s" | "c" | "m" | "t" | "d";
const TABS: [Tab, string][] = [["p", "Profile"], ["b", "Branding"], ["s", "Security"], ["c", "Connections"], ["m", "Payments"], ["t", "Phone"], ["d", "Your data"]];
const TAB_OF: Partial<Record<string, Tab>> = { name: "p", website: "p", industry: "p", logo: "b", accent: "b", allowedDomain: "s", signOutAfter: "s", keepRecordings: "s" };
const FOCUS: Partial<Record<string, string>> = { name: "sn", website: "sw", industry: "si", logo: "sl", accent: "sc", allowedDomain: "sd", signOutAfter: "so", keepRecordings: "sk" };

/**
 * Company settings for the owner, one tab at a time: profile, security, connections, phone, payments, branding,
 * support access.
 */
export function SettingsView({ base, requireMfa, closing, options, connections, phone, payments = null, initialTab, ringCentral = null, support = null, app = null, twoStep = null }: {
  base: V; requireMfa: boolean; closing: string | null; options: { industries: string[]; signOut: string[]; keep: string[] };
  connections: ConnectionView[] | null; phone: PhoneView; payments?: PaymentsView; initialTab?: string;
  ringCentral?: { enabled: boolean; confirmed: boolean; confirmedOn: string | null } | null;
  /** ProveAndLaunch support's requests to look inside the business; null when they couldn't be loaded. */
  support?: SupportRow[] | null;
  /** The branded app (white-label); null when it couldn't be loaded. */
  app?: BrandedAppView;
  /** The owner's own two-step sign-in (their account, not the business rule); null when it couldn't be loaded. */
  twoStep?: TwoStepView | null;
}) {
  const { run, fire, pending } = useRun();
  const toast = useToast();
  const { ask, dialog } = useConfirm();
  const [tab, setTab] = useState<Tab>(initialTab === "connections" ? "c" : initialTab === "payments" ? "m" : initialTab === "phone" ? "t" : initialTab === "security" ? "s" : initialTab === "branding" ? "b" : "p");
  const [d, setD] = useState<Partial<V>>({});
  const [err, setErr] = useState<{ field: string; msg: string } | null>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [logoErr, setLogoErr] = useState("");
  const v: V = { ...base, ...d };
  const changed = (Object.keys(d) as (keyof V)[]).filter((k) => d[k] !== base[k]);
  const set = (k: keyof V) => (e: { target: { value: string } }) => { setD({ ...d, [k]: e.target.value }); if (err?.field === k) setErr(null); };
  const fe = (k: string) => (err?.field === k ? err.msg : "");
  const h = v.accent.replace("#", "");
  const lum = (parseInt(h.slice(0, 2), 16) * 299 + parseInt(h.slice(2, 4), 16) * 587 + parseInt(h.slice(4, 6), 16) * 114) / 1000;

  // Logo upload (Branding tab): checked here for size, then on the server by its bytes. Uploads as soon as it's chosen.
  const pickLogo = async (f: File | undefined) => {
    if (!f) return;
    const input = document.getElementById("slf") as HTMLInputElement | null;
    if (f.size > LOGO_MAX_KB * 1024) { setLogoErr(`Use an image of ${LOGO_MAX_KB} KB or less.`); if (input) input.value = ""; return; }
    const form = new FormData(); form.set("logo", f);
    await run(A.uploadAppLogo(form), { onOk: () => setLogoErr(""), onFail: (r) => setLogoErr(r.error) });
    if (input) input.value = "";
  };
  const removeLogo = () => ask({ title: "Remove your logo?", description: "Your short name shows in its place.", verb: "Remove logo" },
    () => run(A.removeAppLogo(), { onOk: () => setLogoErr("") }));

  const showErr = (field: string, msg: string) => {
    setErr({ field, msg });
    const t = TAB_OF[field]; if (t) setTab(t);
    setTimeout(() => document.getElementById(FOCUS[field] ?? "")?.focus(), 40);
  };
  const save = async () => {
    if (!v.name.trim()) return showErr("name", "Enter your business name.");
    if (v.allowedDomain && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(v.allowedDomain.trim())) return showErr("allowedDomain", "Enter just the domain, like business.com.");
    const patch = Object.fromEntries(changed.map((k) => [k, v[k]]));
    await run(A.saveSettings(patch), { onOk: () => { setD({}); setErr(null); }, onFail: (r) => (r.field ? showErr(r.field, r.error) : toast(r.error)) });
  };
  const toggleMfa = () => {
    if (!requireMfa) return fire(A.setRequireMfa({ on: true }));
    ask({ title: "Make two-step sign-in optional?", description: "A stolen password alone would be enough to get in. People who already use it keep it.", verb: "Make it optional", danger: true, typeToConfirm: base.name },
      () => run(A.setRequireMfa({ on: false, typed: base.name })));
  };
  const exp = () => ask({ title: "Export all business data?", description: "The file holds customer names, emails and phone numbers. The export is recorded in Activity.", verb: "Export data", typeToConfirm: base.name },
    () => run(A.exportData({ typed: base.name }), { onOk: (r) => { for (const f of (r.data?.files ?? []) as { filename: string; csv: string }[]) download(f.csv, f.filename, toast); } }));
  const closeB = () => ask({ title: `Ask to close ${base.name}?`, description: "Your team keeps working until Prove and Launch confirms. After that, everything is kept for 30 days.", verb: "Request closing", danger: true, typeToConfirm: base.name },
    () => run(A.requestClosing({ typed: base.name })));
  const onTabKey = (e: KeyboardEvent, i: number) => {
    const s = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!s) return;
    const n = (i + s + TABS.length) % TABS.length;
    setTab(TABS[n][0]); tabRefs.current[n]?.focus();
  };

  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Business</span><h1 className="display d-m">Settings</h1><p className="lede">Profile, branding, security, connections, payments and your data.</p></div></div>
      <div className="tabs" role="tablist" aria-label="Settings">
        {TABS.map(([k, l], i) => (
          <button key={k} ref={(el) => { tabRefs.current[i] = el; }} type="button" id={`tab-${k}`} className={"tab" + (tab === k ? " on" : "")} role="tab" aria-selected={tab === k}
            aria-controls={`panel-${k}`} tabIndex={tab === k ? 0 : -1} onClick={() => setTab(k)} onKeyDown={(e) => onTabKey(e, i)}>{l}</button>
        ))}
      </div>
      <div id={`panel-${tab}`} role="tabpanel" aria-labelledby={`tab-${tab}`}>
        {tab === "p" && (
          <section className="panel pad stack" style={{ gap: 20, maxWidth: 640 }}>
            <Field id="sn" label="Business name" error={fe("name")}><input id="sn" className="input" value={v.name} onChange={set("name")} aria-invalid={!!fe("name")} aria-describedby={fe("name") ? "snx" : undefined} autoComplete="organization" maxLength={200} /></Field>
            <Field id="sw" label="Website" error={fe("website")}><input id="sw" className="input" type="url" autoComplete="url" spellCheck={false} value={v.website} onChange={set("website")} aria-invalid={!!fe("website")} aria-describedby={fe("website") ? "swx" : undefined} /></Field>
            <Field id="si" label="Industry" error={fe("industry")}><select id="si" className="select" value={v.industry} onChange={set("industry")}>{options.industries.map((o) => <option key={o}>{o}</option>)}</select></Field>
          </section>
        )}
        {tab === "b" && (
          <div className="split">
            <section className="panel pad stack" style={{ gap: 20 }}>
              <LogoField logo={app?.logo ?? null} name={v.name} pending={pending} error={logoErr} onPick={pickLogo} onRemove={removeLogo} />
              <Field id="sl" label="Short name, shown when there’s no logo" error={fe("logo")}><input id="sl" className="input" maxLength={14} autoComplete="off" value={v.logo} onChange={set("logo")} aria-invalid={!!fe("logo")} aria-describedby={fe("logo") ? "slx" : undefined} /></Field>
              <Field id="sc" label="Accent colour" error={fe("accent")}><div className="row"><input id="sc" className="sw" type="color" value={v.accent} onChange={set("accent")} /><span className="num">{v.accent.toUpperCase()}</span></div></Field>
            </section>
            <section className="panel"><div className="panel-h"><h2 className="h2">How customers see you</h2></div>
              <div className="pad"><div className="prev">
                <div style={{ background: "#111", color: "#fff", padding: 20, font: "400 28px/1 Anton, sans-serif", textTransform: "uppercase" }}>
                  {/* eslint-disable-next-line @next/next/no-img-element -- a data URL from our own server, no optimisation needed */}
                  {app?.logo ? <img src={app.logo} alt={`${v.name} logo`} style={{ maxHeight: 32, maxWidth: 160, display: "block" }} /> : (v.logo || v.name)}
                </div>
                <div style={{ padding: 20 }} className="stack"><span>Hi Daniel, thanks for your time today.</span>
                  <span className="btn" style={{ alignSelf: "flex-start", background: v.accent, color: lum > 140 ? "#111111" : "#FFFFFF", borderColor: v.accent }}>See the proposal</span></div>
              </div></div>
            </section>
          </div>
        )}
        {tab === "b" && <div style={{ marginTop: 20 }}><BrandedAppPanel data={app} /></div>}
        {tab === "s" && (
          <section className="panel" style={{ maxWidth: 720 }}>
            <div className="list"><div className="li"><span className="grow"><b>Two-step sign-in for everyone</b><small>People without it are asked to set it up next time they sign in</small></span>
              <button type="button" className={"toggle" + (requireMfa ? " on" : "")} role="switch" aria-checked={requireMfa} aria-label="Two-step sign-in for everyone" disabled={pending} onClick={toggleMfa} /></div>
              <div className="li"><span className="grow"><b>Your own two-step sign-in</b><small>{twoStep ? twoStepDetail(twoStep) : "We couldn’t load this right now. Refresh the page to try again."}</small></span>
                {twoStep && <TwoStepOff status={twoStep} />}</div></div>
            <div className="pad stack" style={{ gap: 20 }}>
              <Field id="sd" label="Only allow emails from" error={fe("allowedDomain")} hint="Leave empty to allow any work email.">
                <input id="sd" className="input" autoComplete="off" spellCheck={false} placeholder="business.com…" value={v.allowedDomain} onChange={set("allowedDomain")} aria-invalid={!!fe("allowedDomain")} aria-describedby={fe("allowedDomain") ? "sdx sdh" : "sdh"} />
              </Field>
              <Field id="so" label="Sign people out after" error={fe("signOutAfter")}><select id="so" className="select" value={v.signOutAfter} onChange={set("signOutAfter")}>{options.signOut.map((o) => <option key={o}>{o}</option>)}</select></Field>
              <Field id="sk" label="Keep call recordings for" error={fe("keepRecordings")}><select id="sk" className="select" value={v.keepRecordings} onChange={set("keepRecordings")}>{options.keep.map((o) => <option key={o}>{o}</option>)}</select></Field>
            </div>
          </section>
        )}
        {tab === "s" && <SupportAccessPanel rows={support} />}
        {tab === "c" && <ConnectionsTab connections={connections} />}
        {tab === "m" && <PaymentsTab data={payments} />}
        {tab === "t" && (
          <>
            <PhoneTab phone={phone} />
            {ringCentral && <section className="panel" style={{ maxWidth: 720, marginTop: 20 }} aria-label="RingCentral"><RingCentralSettings rc={ringCentral} pending={pending} fire={fire} ask={ask} run={run} /></section>}
          </>
        )}
        {tab === "d" && (
          <section className="panel" style={{ maxWidth: 720 }}>
            <div className="list">
              <div className="li"><span className="grow"><b>Export everything</b><small>Accounts, contacts, deals, calls and notes as CSV files</small></span><button type="button" className="btn ghost" onClick={exp}>Export data</button></div>
              <div className="li"><span className="grow"><b>Close this business</b><small>{closing ? `You asked to close it on ${closing}. Prove and Launch will confirm by email.` : "Prove and Launch keeps your data for 30 days, then removes it for good"}</small></span>
                <button type="button" className="btn danger" disabled={!!closing} onClick={closeB}>{closing ? "Closing requested" : "Request closing"}</button></div>
            </div>
          </section>
        )}
      </div>
      {changed.length > 0 && (
        <div className="draft" role="status"><b>You have changes to save</b><span className="sp" />
          <button type="button" className="btn ghost" onClick={() => { setD({}); setErr(null); }}>Discard changes</button>
          <button type="button" className="btn lime" disabled={pending} aria-busy={pending} onClick={save}>Save changes</button></div>
      )}
      {dialog}
    </>
  );
}

/**
 * The business's own RingCentral. The owner turns it on for the team, and is reminded to switch on RingCentral's
 * automatic recording announcement; nothing recorded comes in until they confirm it (consent on every recorded call).
 */
function RingCentralSettings({ rc, pending, fire, ask, run }: { rc: { enabled: boolean; confirmed: boolean; confirmedOn: string | null }; pending: boolean;
  fire: ReturnType<typeof useRun>["fire"]; run: ReturnType<typeof useRun>["run"]; ask: ReturnType<typeof useConfirm>["ask"] }) {
  const toggleUse = () => rc.enabled
    ? ask({ title: "Turn off RingCentral calling?", danger: true, verb: "Turn off calling", description: "Your team can’t press Call on a lead any more, and new RingCentral calls stop showing on leads. Calls already logged stay." },
      () => run(A.setUsesRingCentral({ on: false })))
    : fire(A.setUsesRingCentral({ on: true }));
  const toggleAnn = () => rc.confirmed
    ? ask({ title: "Stop bringing in recordings?", verb: "Stop recordings", description: "New RingCentral recordings and transcripts won’t be added to your leads. Calls still show with their length and outcome." },
      () => run(A.setRecordingAnnouncement({ on: false })))
    : fire(A.setRecordingAnnouncement({ on: true }));
  return (
    <div className="list">
      <div className="li"><span className="grow"><b>Your team uses RingCentral</b><small>Each salesperson connects their own RingCentral in Your settings, then calls leads from Prove and Launch</small></span>
        <button type="button" className={"toggle" + (rc.enabled ? " on" : "")} role="switch" aria-checked={rc.enabled} aria-label="Your team uses RingCentral" disabled={pending} onClick={toggleUse} /></div>
      {rc.enabled && (
        <div className="pad stack" style={{ gap: 12 }}>
          {!rc.confirmed && (
            <div className="notice alert" role="note">
              <span><b>Turn on RingCentral’s automatic recording announcement.</b> In the RingCentral Admin Portal, open Phone System, then Auto-Receptionist, then Call Recording. Turn on automatic recording with its announcement for your salespeople. It needs a RingCentral plan that includes automatic recording. Until you confirm it below, we don’t bring in any recordings or transcripts.</span>
            </div>
          )}
          <div className="li" style={{ padding: 0 }}><span className="grow"><b>RingCentral plays a recording announcement on every call</b>
            <small>{rc.confirmed ? `You confirmed this on ${rc.confirmedOn}. Recordings and transcripts show on your leads.` : "Confirm once it’s on. You’re responsible for telling callers they’re recorded."}</small></span>
            <button type="button" className={"toggle" + (rc.confirmed ? " on" : "")} role="switch" aria-checked={rc.confirmed} aria-label="RingCentral plays a recording announcement on every call" disabled={pending} onClick={toggleAnn} /></div>
        </div>
      )}
    </div>
  );
}

function Field({ id, label, error, hint, children }: { id: string; label: string; error: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>{children}
      {error && <p className="ferr" id={`${id}x`} role="alert">{error}</p>}
      {hint && <span className="small muted" id={`${id}h`}>{hint}</span>}
    </div>
  );
}

function download(csv: string, name: string, toast: (m: string) => void) {
  try {
    const u = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    const a = document.createElement("a"); a.href = u; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(u), 2000);
  } catch { toast("Your browser blocked the download. Allow downloads for this site and try again."); }
}
