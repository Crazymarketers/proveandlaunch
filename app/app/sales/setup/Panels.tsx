"use client";
/**
 * Extra panels on some sales setup screens (client): the do-not-contact list, rep continuity, deletion requests and the deals CSV download.
 */

import { useState, type FormEvent } from "react";
import { Field } from "@/components/ui/Field";
import { useRun } from "@/components/console/useRun";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useToast } from "@/components/ui/Toast";
import * as A from "./actions";
import { createLead } from "@/app/sales/actions";

/** Compliance: the do-not-contact list. */
export function Suppressions({ rows }: { rows: { id: string; value: string; reason: string; when: string }[] }) {
  const { run, fire, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  const [optedOut, setOptedOut] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const shown = rows.filter((r) => !q.trim() || r.value.includes(q.trim().toLowerCase()));

  async function add(e: FormEvent) {
    e.preventDefault();
    if (!value.trim()) { setErr("Enter an email like name@company.com or a domain like company.com."); return; }
    setErr(null);
    await run(A.addSuppression({ value, reason, optedOut }), { onOk: () => { setValue(""); setReason(""); setOptedOut(true); }, onFail: (r) => setErr(r.error) });
  }
  return (
    <>
      <form className="panel pad stack" onSubmit={add} noValidate aria-label="Add to the do-not-contact list" style={{ gap: 16 }}>
        <h2 className="h2">Suppress someone</h2>
        <div className="split even" style={{ gap: 16 }}>
          <Field id="sup-v" label="Email or domain" error={err ?? undefined}>{(p) => <input {...p} className="input" value={value} onChange={(e) => { setValue(e.target.value); setErr(null); }} placeholder="name@company.com or company.com" autoComplete="off" spellCheck={false} maxLength={320} />}</Field>
          <Field id="sup-r" label="Reason (optional)">{(p) => <input {...p} className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Replied “stop”" maxLength={200} />}</Field>
        </div>
        <label className="check small"><input type="checkbox" checked={optedOut} onChange={(e) => setOptedOut(e.target.checked)} />They asked not to be contacted. No business on Prove and Launch will contact this email, as privacy law requires.</label>
        <button type="submit" className="btn lime" style={{ alignSelf: "flex-start" }} disabled={pending}>{pending ? "Suppressing…" : "Suppress"}</button>
      </form>
      <section className="panel" aria-labelledby="sup-h">
        <div className="panel-h"><h2 className="h2" id="sup-h">Do-not-contact list · {rows.length}</h2>
          {rows.length > 5 && <input className="input" style={{ maxWidth: 240 }} placeholder="Search" aria-label="Search the list" value={q} onChange={(e) => setQ(e.target.value)} />}</div>
        {shown.length ? (
          <div className="tbl-wrap" style={{ border: 0 }}><table className="tbl"><thead><tr><th>Contact</th><th>Reason</th><th>When</th><th>Effect</th><th><span className="sr-only">Remove</span></th></tr></thead>
            <tbody>{shown.map((r) => <tr key={r.id}><td className="nm">{r.value}</td><td className="small">{r.reason}</td><td className="small num">{r.when}</td><td className="small">Never contacted</td>
              <td className="r"><button type="button" className="btn ghost sm" onClick={() => ask({ title: `Remove ${r.value}?`, description: "Your team could find and contact them again.", verb: "Remove", danger: true }, () => fire(A.removeSuppression({ id: r.id })))}>Remove</button></td></tr>)}</tbody></table></div>
        ) : <div className="panel empty" style={{ border: 0 }}><b>{rows.length ? "No one matches that search" : "No one has opted out yet"}</b><span className="small">{rows.length ? "Try part of the email or domain." : "Add an email or a whole domain above and they’ll never be contacted."}</span></div>}
        <span className="tiny muted" style={{ display: "block", padding: "12px 16px" }}>Suppressed contacts are skipped by search, lists and every future sequence, across all reps.</span>
      </section>
      {dialog}
    </>
  );
}

/** Compliance: someone asked the business to delete their data. Passed on to ProveAndLaunch, done within 30 days. */
export function DeletionRequests({ rows }: { rows: { id: string; masked: string; status: string; line: string }[] }) {
  const { run, pending } = useRun();
  const [v, setV] = useState({ email: "", phone: "", note: "" });
  const [err, setErr] = useState<{ field?: string; msg: string } | null>(null);
  async function send(e: FormEvent) {
    e.preventDefault();
    if (!v.email.trim() && !v.phone.trim()) { setErr({ field: "email", msg: "Enter their email or phone number." }); return; }
    setErr(null);
    await run(A.requestDeletion(v), { onOk: () => setV({ email: "", phone: "", note: "" }), onFail: (r) => setErr({ field: r.field, msg: r.error }) });
  }
  return (
    <section className="panel" aria-labelledby="del-h">
      <div className="panel-h"><h2 className="h2" id="del-h">Delete someone’s data</h2><span className="small muted">Done within 30 days, across Prove and Launch</span></div>
      <form className="pad stack" onSubmit={send} noValidate style={{ gap: 16 }}>
        <div className="split even" style={{ gap: 16 }}>
          <Field id="del-e" label="Their email" error={err?.field === "email" ? err.msg : undefined}>{(p) => <input {...p} className="input" type="email" value={v.email} onChange={(e) => { setV({ ...v, email: e.target.value }); setErr(null); }} placeholder="name@company.com" autoComplete="off" spellCheck={false} maxLength={320} />}</Field>
          <Field id="del-p" label="Their phone (optional)" error={err?.field === "phone" ? err.msg : undefined}>{(p) => <input {...p} className="input" type="tel" value={v.phone} onChange={(e) => { setV({ ...v, phone: e.target.value }); setErr(null); }} placeholder="+1 512 555 0100" autoComplete="off" maxLength={40} />}</Field>
        </div>
        <Field id="del-n" label="Note (optional)">{(p) => <input {...p} className="input" value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} placeholder="Asked on a call on 2 Dec" maxLength={500} />}</Field>
        {err && !err.field && <p className="ferr" role="alert">{err.msg}</p>}
        <button type="submit" className="btn" style={{ alignSelf: "flex-start" }} disabled={pending}>{pending ? "Sending…" : "Send deletion request"}</button>
        <span className="tiny muted">Their details, leads and history are removed from every business, and they stay on the opt-out list.</span>
      </form>
      {rows.length > 0 && <div className="list">{rows.map((r) => <div className="li" key={r.id}><span className="grow"><b className="small">{r.masked}</b><small>{r.line}</small></span><span className="tag">{r.status}</span></div>)}</div>}
    </section>
  );
}

type Person = { id: string; name: string; active: boolean; open: number; accounts: number; value: string };
type Handover = { id: string; from: string; to: string; reason: string; lastDay: string; count: number; when: string; undone: boolean; canUndo: boolean };

/** Rep continuity: hand one person’s open leads to another, with a 30-day undo. */
export function Continuity({ people, history, reasons }: { people: Person[]; history: Handover[]; reasons: [string, string][] }) {
  const { run, fire, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const holders = people.filter((p) => p.open > 0);
  const [picked, setFrom] = useState(holders[0]?.id ?? "");
  const from = holders.some((h) => h.id === picked) ? picked : holders[0]?.id ?? "";   // after a transfer the picked person may hold nothing
  const takers = people.filter((p) => p.active && p.id !== from);
  const [to, setTo] = useState("");
  const [reason, setReason] = useState(reasons[0][0]);
  const [lastDay, setLastDay] = useState("");
  const [err, setErr] = useState<{ field?: string; msg: string } | null>(null);
  const src = holders.find((p) => p.id === from);
  const dest = takers.find((p) => p.id === to) ?? takers[0];

  function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    if (!src) return setErr({ field: "from", msg: "Pick who is leaving or moving." });
    if (!dest) return setErr({ field: "to", msg: "Invite someone to take over first." });
    ask({ title: `Give ${src.name}’s ${src.open} open ${src.open === 1 ? "lead" : "leads"} to ${dest.name}?`, description: "History stays with each lead. You can undo this for 30 days.", verb: "Transfer" },
      () => run(A.transferBook({ from: src.id, to: dest.id, reason, lastDay }), { onFail: (r) => setErr({ field: r.field, msg: r.error }) }));
  }
  const fe = (k: string) => (err?.field === k ? err.msg : undefined);

  return (
    <>
      {holders.length ? (
        <form className="panel pad stack" onSubmit={submit} noValidate aria-label="Transfer a rep’s leads" style={{ gap: 18 }}>
          <div className="split even" style={{ gap: 16 }}>
            <Field id="ct-from" label="Who is leaving or moving?" error={fe("from")}>{(p) => <select {...p} className="select" value={from} onChange={(e) => { setFrom(e.target.value); setTo(""); }}>{holders.map((o) => <option key={o.id} value={o.id}>{o.name}{o.active ? "" : " (removed)"}</option>)}</select>}</Field>
            <Field id="ct-to" label="Everything goes to" error={fe("to")}>{(p) => <select {...p} className="select" value={dest?.id ?? ""} onChange={(e) => setTo(e.target.value)}>{takers.map((o) => <option key={o.id} value={o.id}>{o.name} · {o.open} open now</option>)}</select>}</Field>
            <Field id="ct-reason" label="Reason" error={fe("reason")}>{(p) => <select {...p} className="select" value={reason} onChange={(e) => setReason(e.target.value)}>{reasons.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>}</Field>
            <Field id="ct-day" label="Last working day (optional)" error={fe("lastDay")}>{(p) => <input {...p} className="input" type="date" value={lastDay} onChange={(e) => setLastDay(e.target.value)} />}</Field>
          </div>
          {src && <div className="kpis"><div className="kpi"><span className="eyebrow">Open leads</span><b className="num">{src.open}</b></div><div className="kpi"><span className="eyebrow">Accounts</span><b className="num">{src.accounts}</b></div><div className="kpi"><span className="eyebrow">Open value</span><b className="num">{src.value}</b></div></div>}
          {err && !err.field && <p className="ferr" role="alert">{err.msg}</p>}
          <button type="submit" className="btn lime" style={{ alignSelf: "flex-start" }} disabled={pending || !dest}>{pending ? "Transferring…" : src && dest ? `Transfer ${src.open} to ${dest.name}` : "Transfer"}</button>
        </form>
      ) : (
        <section className="panel empty"><b>Nobody has open leads to hand over</b><span className="small">When someone on your team holds open leads, you can move them all here in one step.</span></section>
      )}
      <section className="panel" aria-labelledby="ct-h">
        <div className="panel-h"><h2 className="h2" id="ct-h">Handovers</h2><span className="small muted">Undo within 30 days. Every move is in Activity.</span></div>
        {history.length ? (
          <div className="tbl-wrap" style={{ border: 0 }}><table className="tbl"><thead><tr><th>When</th><th>From</th><th>To</th><th>Reason</th><th className="r">Leads</th><th><span className="sr-only">Undo</span></th></tr></thead>
            <tbody>{history.map((h) => <tr key={h.id}><td className="small num">{h.when}</td><td>{h.from}</td><td>{h.to}</td><td className="small">{h.reason}{h.lastDay ? ` · last day ${h.lastDay}` : ""}</td><td className="r num">{h.count}</td>
              <td className="r">{h.undone ? <span className="tag">Undone</span> : h.canUndo ? <button type="button" className="btn ghost sm" disabled={pending} onClick={() => fire(A.undoTransfer({ id: h.id }))}>Undo</button> : <span className="tiny muted">Final</span>}</td></tr>)}</tbody></table></div>
        ) : <div className="panel empty" style={{ border: 0 }}><b>No handovers yet</b><span className="small">Transfers you make show up here.</span></div>}
      </section>
      {dialog}
    </>
  );
}

/** Reports: download the deals table as a CSV file. */
export function DealsCsv({ rows }: { rows: string[][] }) {
  const toast = useToast();
  const cell = (s: string) => (/^[=+\-@\t\r]/.test(s) ? `'${s}` : s);
  const csv = () => rows.map((r) => r.map((c) => `"${cell(c).replace(/"/g, '""')}"`).join(",")).join("\r\n");
  return (
    <button type="button" className="btn ghost sm" disabled={rows.length < 2} onClick={() => {
      const url = URL.createObjectURL(new Blob([csv()], { type: "text/csv;charset=utf-8" }));
      const a = document.createElement("a"); a.href = url; a.download = "team-deals.csv"; a.click(); URL.revokeObjectURL(url);
      toast("Deals downloaded");
    }}>CSV</button>
  );
}

/**
 * Signal detail (2.16): send the decision-makers already found to the Sales Floor as leads, or set the signal aside.
 * Leads are created one by one through the sales workspace action, which checks the plan, opt-outs and audits each.
 */
export function SignalActions({ companyId, ready, dismissed }: { companyId: string; ready: string[]; dismissed: boolean }) {
  const { run, pending } = useRun();
  async function send() {
    await run((async () => {
      let n = 0; let last = "";
      for (const id of ready) { const r = await createLead({ contactId: id }); if (r.ok) n++; else last = r.error; }
      if (!n) return { ok: false as const, error: last || "Nobody here is ready yet. Reveal a verified contact first." };
      return { ok: true as const, message: `${n} sent to the Sales Floor${last ? ` · ${ready.length - n} skipped: ${last}` : ""}` };
    })());
  }
  return (
    <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
      <button type="button" className="btn lime" disabled={pending || !ready.length} onClick={send}>{pending ? "Sending…" : ready.length ? `Send ${ready.length} to Sales Floor` : "Send to Sales Floor"}</button>
      <button type="button" className="btn ghost" disabled={pending} onClick={() => run(A.setSignalRelevant({ companyId, relevant: dismissed }))}>{dismissed ? "Bring back" : "Not relevant"}</button>
    </div>
  );
}

/** Listening wizard, last step: starts (or pauses) listening. Saves only the "active" setting; the server checks it. */
export function StartListening({ active }: { active: boolean }) {
  const { run, pending } = useRun();
  return (
    <div className="panel pad row between" style={{ gap: 16, flexWrap: "wrap" }}>
      <span className="stack s4"><b>{active ? "Listening is switched on" : "Ready to start"}</b>
        <span className="small muted">The listening engine isn’t running yet. {active ? "Listening begins the moment it is switched on." : "Starting saves your choice; listening begins the moment the engine is switched on."} Nothing is spent before then.</span></span>
      <button type="button" className={active ? "btn ghost" : "btn lime"} disabled={pending} onClick={() => run(A.saveSection({ section: "listening", data: { active: !active } }))}>
        {pending ? "Saving…" : active ? "Pause listening" : "Start listening"}</button>
    </div>
  );
}
