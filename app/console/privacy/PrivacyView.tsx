"use client";
/**
 * Console privacy view (client): open and closed deletion requests and the shared opt-out list.
 */

import { useRef, useState, type FormEvent } from "react";
import { Field } from "@/components/ui/Field";
import { useRun } from "@/components/console/useRun";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import * as A from "./actions";

type Open = { id: string; masked: string; contact: string | null; confirmWith: string; note: string; line: string; due: string; urgency: "late" | "soon" | "ok"; matches: string };
/** What the privacy page passes in. */
export type PrivacyProps = {
  open: Open[];
  closed: { id: string; masked: string; status: string; line: string }[];
  optOuts: { id: string; masked: string; kind: string; source: string; business: string | null; note: string; when: string }[];
};
const DUE_CLS = { late: "st bad", soon: "st warn", ok: "st off" } as const;
const CHANNELS: [string, string][] = [["email", "Email"], ["phone", "Phone call"], ["web", "Opt-out page"], ["provider", "Passed on by a data provider"], ["other", "Other"]];

/** Renders deletion requests and opt-outs with their actions. */
export function PrivacyView({ open, closed, optOuts }: PrivacyProps) {
  const [tab, setTab] = useState<"requests" | "list">("requests");
  const late = open.filter((r) => r.urgency === "late").length;
  const form = useRef<HTMLFormElement>(null);
  const startRequest = () => { setTab("requests"); setTimeout(() => { form.current?.scrollIntoView({ behavior: "smooth", block: "start" }); form.current?.querySelector<HTMLInputElement>("input")?.focus(); }, 30); };
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Privacy</span><h1 className="display d-m">Opt-outs & deletion</h1>
        <p className="lede">Anyone who opts out is never contacted again by any business. Deletion requests are done within 30 days.</p></div>
        <div className="ph-r"><button type="button" className="btn lime" onClick={startRequest}>Log a deletion request</button></div></div>
      {late > 0 && <p className="ferr" role="alert">{late} {late === 1 ? "request is" : "requests are"} past the 30-day deadline. Delete or close {late === 1 ? "it" : "them"} today.</p>}
      <div className="seg" role="group" aria-label="Show">
        <button type="button" className={tab === "requests" ? "on" : ""} aria-pressed={tab === "requests"} onClick={() => setTab("requests")}>Deletion requests {open.length}</button>
        <button type="button" className={tab === "list" ? "on" : ""} aria-pressed={tab === "list"} onClick={() => setTab("list")}>Opt-out list {optOuts.length}</button>
      </div>
      {tab === "requests" ? <Requests open={open} closed={closed} formRef={form} /> : <OptOuts rows={optOuts} />}
    </>
  );
}

function Requests({ open, closed, formRef }: { open: Open[]; closed: PrivacyProps["closed"]; formRef: React.RefObject<HTMLFormElement | null> }) {
  const { run, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const [v, setV] = useState({ email: "", phone: "", channel: "email", note: "" });
  const [err, setErr] = useState<{ field?: string; msg: string } | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!v.email.trim() && !v.phone.trim()) { setErr({ field: "email", msg: "Enter their email or phone number." }); return; }
    setErr(null);
    await run(A.logDeletionRequest(v), { onOk: () => setV({ email: "", phone: "", channel: "email", note: "" }), onFail: (r) => setErr({ field: r.field, msg: r.error }) });
  }
  const erase = (r: Open) => ask({ title: `Delete ${r.masked} everywhere?`, danger: true, verb: "Delete their data", typeToConfirm: r.confirmWith,
    description: `${r.matches}. Their contact record, leads, history, notes and drafts are removed from every business for good, and they’re kept on the opt-out list so they can’t come back in. This can’t be undone.` },
    () => run(A.completeDeletion({ id: r.id, typed: r.confirmWith })));
  const close = (r: Open) => ask({ title: `Close the request for ${r.masked} without deleting?`, verb: "Close request", needReason: true,
    description: "Use this only when you couldn’t confirm it was really them, or they withdrew it. Their email and phone are forgotten." },
    (reason) => run(A.cancelDeletion({ id: r.id, reason })));

  return (
    <>
      <form ref={formRef} className="panel pad stack" onSubmit={submit} noValidate aria-labelledby="dr-h" style={{ gap: 16, scrollMarginTop: 80 }}>
        <h2 className="h2" id="dr-h">Log a deletion request</h2>
        <div className="split even" style={{ gap: 16 }}>
          <Field id="dr-e" label="Their email" error={err?.field === "email" ? err.msg : undefined}>{(p) => <input {...p} className="input" type="email" value={v.email} onChange={(e) => { setV({ ...v, email: e.target.value }); setErr(null); }} placeholder="name@company.com" autoComplete="off" spellCheck={false} maxLength={320} />}</Field>
          <Field id="dr-p" label="Their phone (optional)" error={err?.field === "phone" ? err.msg : undefined}>{(p) => <input {...p} className="input" type="tel" value={v.phone} onChange={(e) => { setV({ ...v, phone: e.target.value }); setErr(null); }} placeholder="+1 512 555 0100" autoComplete="off" maxLength={40} />}</Field>
        </div>
        <div className="split even" style={{ gap: 16 }}>
          <Field id="dr-c" label="How it arrived">{(p) => <select {...p} className="select" value={v.channel} onChange={(e) => setV({ ...v, channel: e.target.value })}>{CHANNELS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>}</Field>
          <Field id="dr-n" label="Note (optional)">{(p) => <input {...p} className="input" autoComplete="off" value={v.note} onChange={(e) => setV({ ...v, note: e.target.value })} placeholder="Emailed privacy@ on 2 Dec" maxLength={500} />}</Field>
        </div>
        {err && !err.field && <p className="ferr" role="alert">{err.msg}</p>}
        <button type="submit" className="btn" style={{ alignSelf: "flex-start" }} disabled={pending}>{pending ? "Logging…" : "Log request"}</button>
        <span className="tiny muted">The 30 days start now. Check it’s really them before you delete anything.</span>
      </form>

      <section className="panel" aria-labelledby="open-h"><div className="panel-h"><h2 className="h2" id="open-h">Open · {open.length}</h2></div>
        {open.length ? <div className="list">{open.map((r) => (
          <div className="li" key={r.id} style={{ flexWrap: "wrap" }}>
            <span className={DUE_CLS[r.urgency]}>{r.due}</span>
            <span className="grow"><b>{r.masked}</b><small>{r.line}</small><small>{r.matches}{r.contact ? ` · reach them at ${r.contact}` : ""}</small>{r.note && <small>{r.note}</small>}</span>
            <button type="button" className="btn ghost sm" onClick={() => close(r)}>Close without deleting</button>
            <button type="button" className="btn danger sm" onClick={() => erase(r)}>Delete data</button>
          </div>))}</div>
          : <div className="empty"><h2 className="h2">No open requests</h2><span className="small" style={{ maxWidth: 440 }}>Requests from the opt-out page, from businesses and ones you log above show up here with their deadline.</span></div>}
      </section>

      {closed.length > 0 && (
        <section className="panel" aria-labelledby="closed-h"><div className="panel-h"><h2 className="h2" id="closed-h">Closed</h2></div><div className="list">
          {closed.map((r) => <div className="li" key={r.id}><span className="grow"><b className="small">{r.masked}</b><small>{r.line}</small></span><span className="tag">{r.status}</span></div>)}
        </div></section>
      )}
      {dialog}
    </>
  );
}

function OptOuts({ rows }: { rows: PrivacyProps["optOuts"] }) {
  const { run, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const [value, setValue] = useState("");
  const [note, setNote] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const s = q.trim().toLowerCase();
  const shown = rows.filter((r) => !s || r.masked.toLowerCase().includes(s) || (r.business ?? "").toLowerCase().includes(s));

  async function add(e: FormEvent) {
    e.preventDefault();
    if (!value.trim()) { setErr("Enter an email like name@company.com or a phone number."); return; }
    setErr(null);
    await run(A.addOptOut({ value, note }), { onOk: () => { setValue(""); setNote(""); }, onFail: (r) => setErr(r.error) });
  }
  const remove = (r: PrivacyProps["optOuts"][number]) => ask({ title: `Take ${r.masked} off the opt-out list?`, danger: true, verb: "Take off the list", needReason: true,
    description: "Every business could find and contact them again. Only do this when they’ve asked, in writing, to hear from businesses again." },
    (reason) => run(A.removeOptOut({ id: r.id, reason })));

  return (
    <>
      <form className="panel pad stack" onSubmit={add} noValidate aria-labelledby="oo-h" style={{ gap: 16 }}>
        <h2 className="h2" id="oo-h">Add someone to the opt-out list</h2>
        <div className="split even" style={{ gap: 16 }}>
          <Field id="oo-v" label="Email or phone" error={err ?? undefined}>{(p) => <input {...p} className="input" value={value} onChange={(e) => { setValue(e.target.value); setErr(null); }} placeholder="name@company.com or +1 512 555 0100" autoComplete="off" spellCheck={false} maxLength={320} />}</Field>
          <Field id="oo-n" label="Note (optional)">{(p) => <input {...p} className="input" autoComplete="off" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Replied “stop” to a business" maxLength={300} />}</Field>
        </div>
        <button type="submit" className="btn" style={{ alignSelf: "flex-start" }} disabled={pending}>{pending ? "Adding…" : "Add to the list"}</button>
        <span className="tiny muted">Only a fingerprint and a masked label are kept, never the full email or number.</span>
      </form>
      <section className="panel" aria-labelledby="ool-h">
        <div className="panel-h"><h2 className="h2" id="ool-h">Opt-out list · {rows.length}</h2>
          {rows.length > 5 && <input className="input" style={{ maxWidth: 240 }} type="search" autoComplete="off" placeholder="Search" aria-label="Search the opt-out list" value={q} onChange={(e) => setQ(e.target.value)} />}</div>
        {shown.length ? (
          <div className="tbl-wrap" role="region" aria-label="Opt-out list" tabIndex={0} style={{ border: 0 }}><table className="tbl"><thead><tr><th>Who</th><th>Type</th><th>Added by</th><th>When</th><th><span className="sr-only">Remove</span></th></tr></thead>
            <tbody>{shown.map((r) => <tr key={r.id}><td className="nm">{r.masked}{r.note && <span className="tiny muted" style={{ display: "block" }}>{r.note}</span>}</td><td className="small">{r.kind}</td>
              <td className="small">{r.business ? `${r.source} · ${r.business}` : r.source}</td><td className="small num">{r.when}</td>
              <td className="r"><button type="button" className="btn ghost sm" onClick={() => remove(r)}>Take off</button></td></tr>)}</tbody></table></div>
        ) : <div className="empty"><h2 className="h2">{rows.length ? "No one matches that search" : "No one has opted out yet"}</h2><span className="small">{rows.length ? "Try part of the email domain or a business name." : "People who opt out on the public page, through a business, or here show up in this list."}</span>
          {rows.length > 0 && <button type="button" className="btn ghost sm" onClick={() => setQ("")}>Clear search</button>}</div>}
      </section>
      {dialog}
    </>
  );
}
