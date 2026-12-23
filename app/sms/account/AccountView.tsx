/**
 * The SMS Account page (client): the sign-out time and ID checks. Everything typed here is only a request: the server
 * checks the owner, the platform's longest sign-out time, the authenticator code for a longer one, and every paper's
 * size and type from its bytes before it is encrypted and stored.
 */
"use client";
import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { MySignOut } from "@/platform/identity/controls";
import type { MyKyc, KycPaper } from "@/platform/identity/kyc";
import { addKycPaper, askKycLevel, setMySignOut, withdrawKyc } from "../actions";
import { n } from "../format";

// Plain names for the papers (same as KYC_PAPER_LABELS on the server; kept here so this file stays browser-only).
const PAPER: Record<KycPaper, string> = {
  id_card: "Owner’s ID (passport, national ID or driver’s licence)",
  company_registration: "Company registration certificate",
  utility_bill: "Proof of address (a recent utility bill)",
  director_id: "A director’s ID",
  tax_certificate: "Tax certificate",
};
const STATUS: Record<string, [string, string]> = { pending: ["Being reviewed", "warn"], approved: ["Approved", "ok"], refused: ["Not approved", "off"], withdrawn: ["Withdrawn", "off"] };
const day = (d: Date | string) => new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const whole = (v: string) => v.replace(/[^0-9]/g, "");
const MB = (b: number) => `${(b / 1_000_000).toFixed(1)} MB`;

/** Renders the page. */
export function AccountView({ signOut, kyc, space, alerts }: { signOut: MySignOut; kyc: MyKyc; space: string; alerts?: ReactNode }) {
  const { run, fire } = useRun();
  const [editing, setEditing] = useState(false);
  const [asking, setAsking] = useState(false);
  const [adding, setAdding] = useState(false);
  const waiting = kyc.requests.find((r) => r.status === "pending") ?? null;
  const higher = kyc.levels.filter((l) => l.level > kyc.current.level);
  const wantLevel = waiting ? kyc.levels.find((l) => l.level === waiting.level) : null;
  const missing = wantLevel ? wantLevel.needs.filter((k) => !waiting!.papers.some((p) => p.kind === k)) : [];
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">{space}</span><h1 className="display d-m">Account</h1>
        <p className="lede">How long your team stays signed in, your alerts, and your business’s ID checks.</p></div>
        {!waiting && higher.length > 0 && <div className="ph-r"><button type="button" className="btn lime" onClick={() => setAsking(true)}>Raise your level</button></div>}</div>

      <section className="panel" aria-labelledby="so-h"><div className="panel-h"><h2 className="h2" id="so-h">Sign-out time</h2>
        <button type="button" className="btn ghost sm" onClick={() => setEditing(true)}>Change</button></div>
        <div className="pad small">Anyone in your business who sits idle for <b className="num">{signOut.minutes ?? signOut.defaultMinutes} minutes</b> is signed out
          {signOut.minutes === null ? " (the standard time)." : "."} A shorter time is safer on shared computers.</div>
      </section>

      {alerts}

      <section className="panel" aria-labelledby="kyc-h"><div className="panel-h"><h2 className="h2" id="kyc-h">ID checks</h2>
        <span className="st ok">Level {kyc.current.level}: {kyc.current.name}</span></div>
        <div className="pad small">{kyc.current.topupCredits30d === null ? "No limit on credits you can buy here." : <>You can buy up to <b className="num">{n(kyc.current.topupCredits30d)}</b> credits on the top-up page every 30 days.</>}
          {higher.length ? " Send your papers to raise the limit." : ""}</div>
        {higher.length > 0 && <div className="list">{higher.map((l) => <div className="li" key={l.level}><span className="grow"><b className="small">Level {l.level}: {l.name}</b>
          <small>{l.topupCredits30d === null ? "No top-up limit" : `Up to ${n(l.topupCredits30d)} credits in 30 days`}{l.mayResell ? "" : " · can’t resell"} · needs {l.needs.length ? l.needs.map((k) => PAPER[k]).join("; ") : "no papers"}</small></span></div>)}</div>}
        {waiting && <div className="pad stack s12">
          <div className="notice" role="status"><b>Level {waiting.level} is being reviewed.</b> {missing.length ? `Still needed: ${missing.map((k) => PAPER[k]).join("; ")}.` : "Every paper is in. We’ll let you know here."}</div>
          {waiting.papers.length > 0 && <ul className="small">{waiting.papers.map((p) => <li key={p.id}>{PAPER[p.kind]}: {p.fileName} <span className="muted num">({MB(p.bytes)})</span></li>)}</ul>}
          <span className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="btn" onClick={() => setAdding(true)} disabled={!kyc.storageReady}>Add a paper</button>
            <button type="button" className="btn ghost" onClick={() => fire(withdrawKyc({ requestId: waiting.id }))}>Withdraw request</button></span>
          {!kyc.storageReady && <small className="muted">File uploads aren’t switched on for this site yet. Try again later.</small>}
        </div>}
        {kyc.requests.filter((r) => r.status !== "pending").length > 0 && <div className="list">{kyc.requests.filter((r) => r.status !== "pending").slice(0, 5).map((r) =>
          <div className="li" key={r.id}><span className="grow"><b className="small">Level {r.level} <span className={"st " + STATUS[r.status][1]}>{STATUS[r.status][0]}</span></b>
            <small>Sent {day(r.createdAt)}{r.decidedAt ? ` · decided ${day(r.decidedAt)}` : ""}{r.decisionNote ? ` · “${r.decisionNote}”` : ""}</small></span></div>)}</div>}
        {!higher.length && !waiting && <div className="pad small muted">Your business is at the highest level we offer.</div>}
      </section>

      {editing && <SignOutDialog s={signOut} onClose={() => setEditing(false)} submit={(v) => runForm(run, setMySignOut(v), () => setEditing(false))} />}
      {asking && <AskDialog levels={higher} onClose={() => setAsking(false)} submit={(v) => runForm(run, askKycLevel(v), () => setAsking(false))} />}
      {adding && waiting && <PaperDialog requestId={waiting.id} needs={wantLevel?.needs ?? []} onClose={() => setAdding(false)}
        submit={(fd) => runForm(run, addKycPaper(fd), () => setAdding(false))} />}
    </div>
  );
}

function SignOutDialog({ s, onClose, submit }: { s: MySignOut; onClose: () => void; submit: (v: { minutes: number | null; code?: string }) => Promise<FormError> }) {
  const [standard, setStandard] = useState(s.minutes === null);
  const [minutes, setMinutes] = useState(String(s.minutes ?? s.defaultMinutes));
  const [code, setCode] = useState("");
  const chosen = standard ? s.defaultMinutes : Number(minutes || 0);
  const longer = chosen > (s.minutes ?? s.defaultMinutes);
  return (
    <FormDialog eyebrow="Account" title="Sign-out time" verb="Save sign-out time" onClose={onClose}
      onSubmit={() => submit({ minutes: standard ? null : Number(minutes || 0), ...(longer ? { code } : {}) })}>
      <label className="check small"><input type="checkbox" checked={standard} onChange={(e) => setStandard(e.target.checked)} /> Use the standard time ({s.defaultMinutes} minutes)</label>
      {!standard && <div className="field"><label htmlFor="so-m">Minutes idle before sign-out</label>
        <input id="so-m" name="minutes" className="input num" inputMode="numeric" value={minutes} autoFocus onChange={(e) => setMinutes(whole(e.target.value))} />
        <small className="muted">5 to {s.maxMinutes} minutes.</small></div>}
      {longer && <div className="field"><label htmlFor="so-c">Code from your authenticator app</label>
        <input id="so-c" name="code" className="input num" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(whole(e.target.value))} />
        <small className="muted">Needed because a longer time keeps a forgotten session open longer.</small></div>}
    </FormDialog>
  );
}

function AskDialog({ levels, onClose, submit }: { levels: MyKyc["levels"]; onClose: () => void; submit: (v: { level: number; note?: string }) => Promise<FormError> }) {
  const [level, setLevel] = useState(String(levels[0]?.level ?? ""));
  const [note, setNote] = useState("");
  const l = levels.find((x) => String(x.level) === level);
  return (
    <FormDialog eyebrow="ID checks" title="Raise your level" verb="Start request" onClose={onClose}
      onSubmit={() => submit({ level: Number(level), ...(note.trim() ? { note: note.trim() } : {}) })}>
      <div className="field"><label htmlFor="ak-l">Level</label><select id="ak-l" name="level" className="select" value={level} autoFocus onChange={(e) => setLevel(e.target.value)}>
        {levels.map((x) => <option key={x.level} value={x.level}>Level {x.level}: {x.name}</option>)}</select></div>
      {l && <p className="small">You’ll send: {l.needs.length ? l.needs.map((k) => PAPER[k]).join("; ") : "no papers"}. PDF, JPEG or PNG, up to 1.8 MB each.</p>}
      <div className="field"><label htmlFor="ak-n">Note for our team (optional)</label><input id="ak-n" name="note" className="input" maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} /></div>
    </FormDialog>
  );
}

function PaperDialog({ requestId, needs, onClose, submit }: { requestId: string; needs: KycPaper[]; onClose: () => void; submit: (fd: FormData) => Promise<FormError> }) {
  const kinds = needs.length ? needs : (Object.keys(PAPER) as KycPaper[]);
  const [kind, setKind] = useState<KycPaper>(kinds[0]);
  const [file, setFile] = useState<File | null>(null);
  const go = () => {
    if (!file) return Promise.resolve({ error: "Choose a file.", field: "file" });
    if (file.size > 1_800_000) return Promise.resolve({ error: `That file is ${MB(file.size)}. Send one under 1.8 MB: scan at a lower quality or take a photo.`, field: "file" });
    const fd = new FormData(); fd.set("requestId", requestId); fd.set("kind", kind); fd.set("file", file);
    return submit(fd);
  };
  return (
    <FormDialog eyebrow="ID checks" title="Add a paper" verb="Send paper" onClose={onClose} onSubmit={go}>
      <div className="field"><label htmlFor="pa-k">Which paper</label><select id="pa-k" name="kind" className="select" value={kind} autoFocus onChange={(e) => setKind(e.target.value as KycPaper)}>
        {kinds.map((k) => <option key={k} value={k}>{PAPER[k]}</option>)}</select></div>
      <div className="field"><label htmlFor="pa-f">File (PDF, JPEG or PNG, up to 1.8 MB)</label>
        <input id="pa-f" name="file" type="file" className="input" accept="application/pdf,image/jpeg,image/png" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></div>
      <small className="muted">Your file is encrypted before it is stored, and only our review team can open it.</small>
    </FormDialog>
  );
}
