"use client";
/**
 * Campaign draft form (client): title, audience and message, sent for approval. Nothing goes out until it's approved.
 */

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { useRun } from "@/components/console/useRun";
import * as A from "../actions";

/** Renders the campaign draft form. */
export function CampaignForm() {
  const router = useRouter();
  const { run, pending } = useRun();
  const [title, setTitle] = useState(""); const [audience, setAudience] = useState(""); const [message, setMessage] = useState("");
  const [err, setErr] = useState<{ field: string; msg: string } | null>(null);
  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) { setErr({ field: "title", msg: "Give it a short title." }); document.getElementById("c-title")?.focus(); return; }
    if (!message.trim()) { setErr({ field: "message", msg: "Write the message you want to send." }); document.getElementById("c-msg")?.focus(); return; }
    await run(A.submitCampaignDraft({ title: title.trim(), audience: audience.trim(), message: message.trim() }), {
      onOk: (r) => { setTitle(""); setAudience(""); setMessage(""); router.push(`/marketing/approvals/${String(r.data?.id)}`); },
      onFail: (r) => setErr({ field: r.field ?? "title", msg: r.error }),
    });
  };
  const e = (f: string) => (err?.field === f ? err.msg : "");
  return (
    <section className="panel" aria-labelledby="h-new"><div className="panel-h"><h2 className="h2" id="h-new">New campaign draft</h2></div>
      <form className="pad stack" onSubmit={send} noValidate>
        <div className="field"><label htmlFor="c-title">Title</label>
          <input id="c-title" className="input" maxLength={200} value={title} onChange={(x) => { setTitle(x.target.value); setErr(null); }} aria-invalid={!!e("title")} aria-describedby={e("title") ? "c-title-e" : undefined} autoComplete="off" />
          {e("title") && <p className="ferr" id="c-title-e" role="alert">{e("title")}</p>}</div>
        <div className="field"><label htmlFor="c-aud">Who it’s for</label>
          <input id="c-aud" className="input" maxLength={2000} value={audience} onChange={(x) => setAudience(x.target.value)} autoComplete="off" /></div>
        <div className="field"><label htmlFor="c-msg">Message</label>
          <textarea id="c-msg" className="input" rows={6} maxLength={8000} value={message} onChange={(x) => { setMessage(x.target.value); setErr(null); }} aria-invalid={!!e("message")} aria-describedby={e("message") ? "c-msg-e" : undefined} />
          {e("message") && <p className="ferr" id="c-msg-e" role="alert">{e("message")}</p>}</div>
        <div className="row"><button className="btn lime" type="submit" disabled={pending} aria-busy={pending}>Send for approval</button></div>
      </form>
    </section>
  );
}
