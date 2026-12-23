/**
 * Console ID checks (client): requests waiting, oldest first, with their papers and what's missing; approve or refuse
 * with a note; recent decisions; and the levels. The server checks the permission, refuses an approval while a needed
 * paper is missing, and writes the decision to the platform's audit log and the business's own.
 */
"use client";
import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FIELDS_GRID, FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { KycConsole, KycLevel, KycPaper } from "@/platform/identity/kyc";
import { decideKyc, saveKycLevel } from "../../actions";

// Same words as KYC_PAPER_LABELS in platform/identity/kyc.ts (server-only).
const PAPER: Record<KycPaper, string> = {
  id_card: "Owner’s ID", company_registration: "Company registration", utility_bill: "Proof of address",
  director_id: "Director’s ID", tax_certificate: "Tax certificate",
};
const PAPERS = Object.keys(PAPER) as KycPaper[];
const n = (x: number) => x.toLocaleString("en-GB");
const day = (d: Date | string) => new Date(d).toISOString().slice(0, 10);
const whole = (v: string) => v.replace(/[^0-9]/g, "");
type Waiting = KycConsole["waiting"][number];

/** Renders the page. */
export function KycConsoleView({ k, tabs }: { k: KycConsole; tabs: ReactNode }) {
  const { run } = useRun();
  const [deciding, setDeciding] = useState<{ r: Waiting; approve: boolean } | null>(null);
  const [level, setLevel] = useState<KycLevel | "new" | null>(null);
  const nextLevel = Math.max(...k.levels.map((l) => l.level)) + 1;
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">ID checks</h1>
        <p className="lede">Businesses send papers to raise their level. Each level sets how much they may buy and whether they may resell.</p></div>
        {nextLevel <= 5 && <div className="ph-r"><button type="button" className="btn lime" onClick={() => setLevel("new")}>Add a level</button></div>}</div>
      {tabs}

      <section className="panel" aria-labelledby="kw-h"><div className="panel-h"><h2 className="h2" id="kw-h">Waiting for review</h2></div>
        {k.waiting.length ? <div className="list">{k.waiting.map((r) => <div className="li" key={r.id} style={{ flexWrap: "wrap" }}><span className="grow">
          <b className="small">{r.business} · level {r.level} {r.missing.length ? <span className="st warn">{r.missing.length} missing</span> : <span className="st ok">Complete</span>}</b>
          <small>Sent {day(r.createdAt)}{r.note ? ` · “${r.note}”` : ""}{r.missing.length ? ` · missing: ${r.missing.map((x) => PAPER[x]).join(", ")}` : ""}</small>
          {r.papers.length > 0 && <small>{r.papers.map((p) => <span key={p.id}><a href={`/console/sms/kyc/paper/${p.id}`}>{PAPER[p.kind]}</a> </span>)}<span className="muted">Each opening is recorded in the audit log.</span></small>}</span>
          <button type="button" className="btn ghost sm" onClick={() => setDeciding({ r, approve: false })}>Refuse</button>
          <button type="button" className="btn sm" onClick={() => setDeciding({ r, approve: true })} disabled={r.missing.length > 0}>Approve</button>
        </div>)}</div> : <section className="pad empty"><span className="small">Nothing waiting. Requests appear here when a business owner asks for a higher level.</span></section>}
      </section>

      <section className="panel" aria-labelledby="kl-h"><div className="panel-h"><h2 className="h2" id="kl-h">Levels</h2></div>
        <div className="list">{k.levels.map((l) => <div className="li" key={l.level}><span className="grow"><b className="small">Level {l.level}: {l.name}</b>
          <small>{l.topupCredits30d === null ? "No top-up limit" : `Up to ${n(l.topupCredits30d)} credits in 30 days`} · {l.mayResell ? "may resell" : "can’t resell"} · needs {l.needs.length ? l.needs.map((x) => PAPER[x]).join(", ") : "nothing"}</small></span>
          <button type="button" className="btn ghost sm" onClick={() => setLevel(l)} aria-label={`Change level ${l.level}`}>Change</button></div>)}</div>
      </section>

      <section className="panel" aria-labelledby="kd-h"><div className="panel-h"><h2 className="h2" id="kd-h">Recent decisions</h2></div>
        {k.decided.length ? <div className="list">{k.decided.map((r) => <div className="li" key={r.id}><span className="grow">
          <b className="small">{r.business} · level {r.level} <span className={"st " + (r.status === "approved" ? "ok" : "off")}>{r.status === "approved" ? "Approved" : r.status === "refused" ? "Refused" : "Withdrawn"}</span></b>
          <small>{r.decidedAt ? day(r.decidedAt) : ""}{r.decisionNote ? ` · “${r.decisionNote}”` : ""}</small></span></div>)}</div>
          : <section className="pad empty"><span className="small">No decisions yet.</span></section>}
      </section>

      {deciding && <Decide d={deciding} onClose={() => setDeciding(null)} submit={(note, code) => runForm(run, decideKyc({ requestId: deciding.r.id, approve: deciding.approve, note, ...(deciding.approve ? { code } : {}) }), () => setDeciding(null))} />}
      {level && <LevelDialog l={level === "new" ? null : level} next={nextLevel} onClose={() => setLevel(null)} submit={(v) => runForm(run, saveKycLevel(v), () => setLevel(null))} />}
    </>
  );
}

function CodeField({ code, setCode }: { code: string; setCode: (v: string) => void }) {
  return <div className="field"><label htmlFor="kc-c">Code from your authenticator app</label>
    <input id="kc-c" name="code" className="input num" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(whole(e.target.value))} />
    <small className="muted">Needed because levels decide how much a business may buy.</small></div>;
}

function Decide({ d, onClose, submit }: { d: { r: Waiting; approve: boolean }; onClose: () => void; submit: (note: string, code: string) => Promise<FormError> }) {
  const [note, setNote] = useState("");
  const [code, setCode] = useState("");
  return (
    <FormDialog eyebrow="ID checks" title={`${d.approve ? "Approve" : "Refuse"} level ${d.r.level} for ${d.r.business}?`} verb={d.approve ? "Approve level" : "Refuse request"} danger={!d.approve} onClose={onClose} onSubmit={() => submit(note.trim(), code)}>
      <p className="small">{d.approve ? "The business moves to this level at once." : "The business sees your note, so say what to send instead."}</p>
      <div className="field"><label htmlFor="kd-n">{d.approve ? "Note (optional)" : "Why"}</label><input id="kd-n" name="note" className="input" maxLength={1000} value={note} autoFocus onChange={(e) => setNote(e.target.value)} /></div>
      {d.approve && <CodeField code={code} setCode={setCode} />}
    </FormDialog>
  );
}

function LevelDialog({ l, next, onClose, submit }: { l: KycLevel | null; next: number; onClose: () => void; submit: (v: KycLevel & { code: string }) => Promise<FormError> }) {
  const [code, setCode] = useState("");
  const [name, setName] = useState(l?.name ?? "");
  const [needs, setNeeds] = useState<KycPaper[]>(l?.needs ?? []);
  const [limit, setLimit] = useState(l?.topupCredits30d ? String(l.topupCredits30d) : "");
  const [mayResell, setMayResell] = useState(l?.mayResell ?? true);
  const level = l?.level ?? next;
  return (
    <FormDialog eyebrow="ID checks" title={l ? `Change level ${level}` : `Add level ${level}`} verb="Save level" wide onClose={onClose}
      onSubmit={() => submit({ level, name: name.trim(), needs, topupCredits30d: limit ? Number(limit) : null, mayResell, code })}>
      <div style={FIELDS_GRID}>
        <div className="field"><label htmlFor="lv-n">Name</label><input id="lv-n" name="name" className="input" maxLength={60} value={name} autoFocus onChange={(e) => setName(e.target.value)} /></div>
        <div className="field"><label htmlFor="lv-l">Most credits bought in 30 days</label><input id="lv-l" name="topupCredits30d" className="input num" inputMode="numeric" value={limit} onChange={(e) => setLimit(whole(e.target.value))} />
          <small className="muted">Empty = no limit.</small></div>
      </div>
      {level > 0 && <fieldset className="stack s8" style={{ border: 0, padding: 0 }}><legend className="small">Papers needed</legend>
        {PAPERS.map((p) => <label key={p} className="check small"><input type="checkbox" checked={needs.includes(p)} onChange={(e) => setNeeds(e.target.checked ? [...needs, p] : needs.filter((x) => x !== p))} /> {PAPER[p]}</label>)}</fieldset>}
      <label className="check small"><input type="checkbox" checked={mayResell} onChange={(e) => setMayResell(e.target.checked)} /> Businesses at this level may be resellers</label>
      <CodeField code={code} setCode={setCode} />
    </FormDialog>
  );
}
