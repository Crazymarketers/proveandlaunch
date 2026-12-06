"use client";
/**
 * Lead import form (client): paste rows from a spreadsheet or CSV, optionally say which ad they came from (owner), and
 * see what was added and skipped. The server checks everything again.
 */

import { useState, useTransition } from "react";
import Link from "next/link";
import { Field } from "@/components/ui/Field";
import { importLeads, type ImportOut } from "./actions";

/** The import form. `ads` lists the owner's launched ads (empty for salespeople). */
export function ImportForm({ ads }: { ads: { id: string; label: string }[] }) {
  const [text, setText] = useState("");
  const [launchId, setLaunchId] = useState("");
  const [err, setErr] = useState<{ field?: string; msg: string } | null>(null);
  const [done, setDone] = useState<Extract<ImportOut, { ok: true }> | null>(null);
  const [pending, start] = useTransition();

  async function readFile(f: File | undefined) {
    if (!f) return;
    if (f.size > 400_000) { setErr({ field: "text", msg: "That file is too big. Import up to 500 people at a time." }); return; }
    setText(await f.text()); setErr(null); setDone(null);
  }

  return (
    <form className="stack s16" noValidate onSubmit={(e) => { e.preventDefault(); start(async () => {
      const r = await importLeads({ text, launchId: launchId || null });
      if (r.ok) { setDone(r); setErr(null); setText(""); } else { setErr({ field: r.field, msg: r.error }); setDone(null); }
    }); }}>
      <Field label="People to add" help="First row names the columns: Name (or First name and Last name), Email, Phone, Company, Title. Each person needs an email or a phone. Up to 500 at a time." error={err?.field === "text" ? err.msg : undefined}>
        {(p) => <textarea className={"textarea" + (err?.field === "text" ? " err" : "")} {...p} rows={10} value={text} maxLength={400000} style={{ fontFamily: "var(--mono)" }}
          onChange={(e) => { setText(e.target.value); setErr(null); setDone(null); }} placeholder={"Name,Email,Phone,Company\nJo Bloggs,jo@acme.com,+1 512 555 0100,Acme"} />}
      </Field>
      <div className="field">
        <label htmlFor="imp-file">Or choose a CSV file</label>
        <input id="imp-file" type="file" accept=".csv,text/csv,text/plain" onChange={(e) => readFile(e.target.files?.[0])} />
      </div>
      {ads.length > 0 && (
        <Field label="Where did these people come from?" help="Leads from an ad are tied to the research behind it, so Learning can see what they went on to do." error={err?.field === "launchId" ? err.msg : undefined}>
          {(p) => <select className="select" {...p} value={launchId} onChange={(e) => { setLaunchId(e.target.value); setErr(null); }}>
            <option value="">My own list or customers</option>
            {ads.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
          </select>}
        </Field>
      )}
      {err && err.field !== "text" && err.field !== "launchId" && <p className="err-t" role="alert">{err.msg}</p>}
      {done && (
        <div className="notice lime" role="status">
          <b>{done.message}</b>
          {(done.skipped.optedOut + done.skipped.duplicate + done.skipped.alreadyLead) > 0 && (
            <span className="small" style={{ display: "block" }}>
              {done.skipped.optedOut > 0 && `${done.skipped.optedOut} asked not to be contacted. `}
              {done.skipped.alreadyLead > 0 && `${done.skipped.alreadyLead} were already leads. `}
              {done.skipped.duplicate > 0 && `${done.skipped.duplicate} appeared twice in the list.`}
            </span>
          )}
          {done.created > 0 && <Link className="btn sm" href="/sales/pipeline" style={{ marginTop: 8 }}>Open pipeline</Link>}
        </div>
      )}
      <div><button type="submit" className="btn lime" disabled={pending || !text.trim()} aria-busy={pending}>{pending ? "Importing…" : "Import leads"}</button></div>
    </form>
  );
}
