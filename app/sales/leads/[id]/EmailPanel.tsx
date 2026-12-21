/**
 * "Email" on the lead page: write one email and send it from the person's own mailbox (Gmail, Outlook or another
 * provider). The server checks the opt-out and do-not-contact lists, verification, the daily limit and adds the
 * business's compliance footer, so this panel only explains what will happen. Five states: couldn't load, no mailbox,
 * blocked (with the reason), needs footer, ready (demo or real).
 */
"use client";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { useRun } from "@/components/console/useRun";
import { emailLead } from "../../mail-actions";

/** What the email panel needs for one lead, shaped on the server. */
export type EmailData = {
  mailbox: { state: "demo" } | { state: "not_connected"; hasChoices: boolean } | { state: "connected" | "needs_reconnect"; label: string; address: string };
  blocked: string | null; dailyLimit: number; needsFooter: boolean; thread: { at: string; replied: boolean } | null;
} | null;

/** Email a lead from the rep's own mailbox. The server adds the footer and checks every rule first. */
export function EmailPanel({ leadId, name, email, data, isOwner }: { leadId: string; name: string; email: string | null; data: EmailData; isOwner: boolean }) {
  const { run, pending } = useRun();
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [asReply, setAsReply] = useState(true);
  const [err, setErr] = useState<{ field?: string; msg: string } | null>(null);

  const frame = (children: React.ReactNode, tag?: React.ReactNode) => (
    <section className="card" aria-labelledby="c-email">
      <div className="row between" style={{ flexWrap: "wrap", gap: 8 }}><h2 id="c-email">Email</h2>{tag}</div>
      {children}
    </section>
  );

  if (!data) return frame(<p className="ferr" role="alert" style={{ margin: 0 }}>We couldn’t load your mailbox just now. Nothing was sent. Refresh to try again.</p>);
  const mb = data.mailbox;
  if (mb.state === "not_connected") return frame(mb.hasChoices
    ? <><p className="small" style={{ margin: 0 }}>Connect your Gmail, Outlook or other mailbox to email {name} from your own address.</p>
        <Link className="btn lime" style={{ alignSelf: "flex-start" }} href="/sales/settings">Connect your mailbox</Link></>
    : <p className="small muted" style={{ margin: 0 }}>Sending from your own mailbox isn’t switched on yet. Log emails you send in “Log what happened” below.</p>);
  if (mb.state === "needs_reconnect") return frame(<>
    <div className="notice alert" role="alert">Your {mb.label} sign-in ({mb.address}) stopped working, so nothing can be sent.</div>
    <Link className="btn lime" style={{ alignSelf: "flex-start" }} href="/sales/settings">Connect it again</Link>
  </>, <span className="tag alert">Sign in again</span>);
  if (data.blocked) return frame(<p className="small muted" style={{ margin: 0 }}>{data.blocked}</p>);
  if (data.needsFooter) return frame(<p className="small" style={{ margin: 0 }}>{isOwner
    ? <>Add your compliance footer (postal address and opt-out) in <Link href="/app/sales/setup/email">Sales setup → Email &amp; deliverability</Link> first. Every prospecting email needs one.</>
    : "Your owner needs to add the compliance footer (postal address and opt-out) in Sales setup before anyone can email from here."}</p>);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!subject.trim()) { setErr({ field: "subject", msg: "Add a subject." }); return; }
    if (!body.trim()) { setErr({ field: "body", msg: "Write your message." }); return; }
    setErr(null);
    await run(emailLead({ leadId, subject: subject.trim(), body, asReply: !!data?.thread && asReply }), {
      onOk: () => { setSubject(""); setBody(""); },
      onFail: (r) => setErr({ field: r.field, msg: r.error }),
    });
  }

  const from = mb.state === "demo" ? "the demo mailbox (nothing is really sent)" : `${mb.address}`;
  return frame(
    <form className="stack" onSubmit={submit} noValidate style={{ gap: 12 }}>
      {data.thread && (
        <label className="check small"><input type="checkbox" checked={asReply} onChange={(e) => setAsReply(e.target.checked)} />
          Send as a reply in your last conversation{data.thread.replied ? ` (${name} replied)` : ""}</label>
      )}
      <div className="field">
        <label htmlFor="em-subject">Subject</label>
        <input id="em-subject" className="input" value={subject} maxLength={200} onChange={(e) => { setSubject(e.target.value); if (err?.field === "subject") setErr(null); }}
          aria-invalid={err?.field === "subject"} aria-describedby={[err?.field === "subject" && "em-subject-e", data.thread && asReply && "em-subject-h"].filter(Boolean).join(" ") || undefined} />
        {data.thread && asReply && <span className="tiny muted" id="em-subject-h">Use the same subject as before; “Re:” is added for you.</span>}
        {err?.field === "subject" && <p className="ferr" id="em-subject-e" role="alert">{err.msg}</p>}
      </div>
      <div className="field">
        <label htmlFor="em-body">Message</label>
        <textarea id="em-body" className="textarea" value={body} maxLength={10_000} rows={7} onChange={(e) => { setBody(e.target.value); if (err?.field === "body") setErr(null); }}
          aria-invalid={err?.field === "body"} aria-describedby={err?.field === "body" ? "em-body-e em-body-h" : "em-body-h"} />
        {err?.field === "body" && <p className="ferr" id="em-body-e" role="alert">{err.msg}</p>}
        <span className="tiny muted" id="em-body-h">Your business’s footer with its postal address and opt-out line is added underneath.</span>
      </div>
      {err && !err.field && <p className="ferr" role="alert" style={{ margin: 0 }}>{err.msg}</p>}
      <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <button type="submit" className="btn lime" disabled={pending}>{pending ? "Sending…" : `Send to ${name}`}</button>
        <span className="tiny muted" style={{ overflowWrap: "anywhere" }}>To {email} · from {from} · up to {data.dailyLimit} a day</span>
      </div>
    </form>,
    mb.state === "demo" ? <span className="tag ghost">Demo mailbox</span> : undefined,
  );
}
