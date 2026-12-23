/**
 * Email newsletters list (client; BetaSMS spec phase 5b): the newsletters with open and click rates, the From
 * addresses, and the dialogs to write a newsletter and ask for an address. The server checks the permission, the
 * approved address, consent, the opt-out list and the limits; this file only gathers the input.
 */
"use client";
import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { EmailSender, Newsletter } from "@/products/messaging/messaging";
import { askEmailSender, createNewsletter } from "../actions";
import { NEWSLETTER_STATE, SENDER_STATE, rate } from "./words";

const n = (x: number) => x.toLocaleString("en-GB");

/** Renders the page body. */
export function EmailView({ newsletters, senders, priceUcr, manage, paused = false }: { newsletters: Newsletter[]; senders: EmailSender[]; priceUcr: number | null; manage: boolean; paused?: boolean }) {
  const { run } = useRun();
  const router = useRouter();
  const [dialog, setDialog] = useState<"write" | "sender" | null>(null);
  const approved = senders.filter((s) => s.status === "approved");
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS</span><h1 className="display d-m">Email newsletters</h1>
        <p className="lede">Email the people who signed up to hear from you, and see who opened it and clicked.</p></div>
        <div className="ph-r">{approved.length ? <button type="button" className="btn lime" onClick={() => setDialog("write")}>Write a newsletter</button>
          : manage ? <button type="button" className="btn lime" onClick={() => setDialog("sender")}>Add a From address</button> : null}</div></div>
      {/* Spam complaints reached 0.3% (finding IND-017): nothing goes out until we lift the pause. */}
      {paused && <div className="notice alert" role="status"><b>Your newsletters are paused.</b> Too many people marked them as spam, so none go out for now. Contact support: we lift the pause once the list is cleaned.</div>}

      <section className="panel" aria-labelledby="nl-h"><div className="panel-h"><h2 className="h2" id="nl-h">Newsletters</h2></div>
        {newsletters.length ? <div className="list">{newsletters.map((x) => { const [w, tone] = NEWSLETTER_STATE[x.status]; const c = x.counts; return (
          <div className="li" key={x.id}><span className="grow">
            <Link href={`/sms/email/${x.id}`} className="small"><b>{x.name}</b></Link>
            <small>{x.subject} · {n(x.recipients)} address{x.recipients === 1 ? "" : "es"}{x.status !== "draft" ? ` · ${rate(c.opened, c.sent)} opened · ${rate(c.clicked, c.sent)} clicked` : ""}</small></span>
            <span className={"tag " + tone}>{w}</span></div>); })}</div>
          : <div className="empty pad"><h3 className="h3">No newsletters yet</h3>
            <span className="small">{approved.length ? "Write one, add the addresses of people who agreed to hear from you, and check the cost before anything is charged."
              : "First you need a From address we’ve approved: it’s the address your newsletters come from."}</span>
            {approved.length ? <button type="button" className="btn ghost" onClick={() => setDialog("write")}>Write a newsletter</button>
              : manage ? <button type="button" className="btn ghost" onClick={() => setDialog("sender")}>Add a From address</button>
              : <span className="small muted">Ask your owner or marketing lead to add one.</span>}</div>}
      </section>

      <section className="panel" aria-labelledby="fr-h"><div className="panel-h"><h2 className="h2" id="fr-h">From addresses</h2>
        {manage && senders.length > 0 && <button type="button" className="btn ghost sm" onClick={() => setDialog("sender")}>Add a From address</button>}</div>
        {senders.length ? <div className="list">{senders.map((s) => { const [w, tone] = SENDER_STATE[s.status]; return (
          <div className="li" key={s.id}><span className="grow"><b className="small">{s.fromName} &lt;{s.fromEmail}&gt;</b>
            <small>{s.postalAddress}{s.note ? ` · ${s.note}` : ""}</small></span><span className={"tag " + tone}>{w}</span></div>); })}</div>
          : <p className="small muted pad">None yet. We check each address’s domain is set up for sending before approving it.</p>}
      </section>

      <p className="small muted">{priceUcr !== null ? `Each email costs ${(priceUcr / 1_000_000).toLocaleString("en-GB", { maximumFractionDigits: 4 })} credits, charged when you start. ` : "Email prices aren’t set yet, so a newsletter can’t start. Ask us under Support. "}
        Every email carries your postal address and an unsubscribe link, and people who unsubscribe are never emailed by your business again. Open rates are a guide: some mail apps block the image that counts opens.</p>

      {dialog === "write" && <WriteDialog senders={approved} onClose={() => setDialog(null)}
        submit={(v) => runForm(run, createNewsletter(v).then((r) => { if (r.ok) router.push(`/sms/email/${r.data.id}`); return r; }), () => setDialog(null))} />}
      {dialog === "sender" && <SenderDialog onClose={() => setDialog(null)} submit={(v) => runForm(run, askEmailSender(v), () => setDialog(null))} />}
    </div>
  );
}

function WriteDialog({ senders, onClose, submit }: { senders: EmailSender[]; onClose: () => void;
  submit: (v: { name: string; senderId: string; subject: string; preheader?: string; body: string; emails: string[]; consent: boolean }) => Promise<FormError> }) {
  const [name, setName] = useState("");
  const [senderId, setSenderId] = useState(senders[0]?.id ?? "");
  const [subject, setSubject] = useState("");
  const [preheader, setPreheader] = useState("");
  const [body, setBody] = useState("");
  const [emails, setEmails] = useState("");
  const [consent, setConsent] = useState(false);
  const list = emails.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
  return (
    <FormDialog eyebrow="Email newsletters" title="Write a newsletter" verb="Check the cost" onClose={onClose}
      onSubmit={() => {
        if (!consent) return Promise.resolve({ error: "Confirm these people agreed to get your emails.", field: "consent" });
        return submit({ name: name.trim(), senderId, subject: subject.trim(), ...(preheader.trim() ? { preheader: preheader.trim() } : {}), body, emails: list, consent: true });
      }}>
      <div className="field"><label htmlFor="nw-n">Name</label>
        <input id="nw-n" name="name" className="input" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        <small className="muted">Only your team sees it.</small></div>
      <div className="field"><label htmlFor="nw-f">From</label>
        <select id="nw-f" name="senderId" className="select" value={senderId} onChange={(e) => setSenderId(e.target.value)}>
          {senders.map((s) => <option key={s.id} value={s.id}>{s.fromName} &lt;{s.fromEmail}&gt;</option>)}</select></div>
      <div className="field"><label htmlFor="nw-s">Subject line</label>
        <input id="nw-s" name="subject" className="input" maxLength={150} value={subject} onChange={(e) => setSubject(e.target.value)} /></div>
      <div className="field"><label htmlFor="nw-p">Preview line (optional)</label>
        <input id="nw-p" name="preheader" className="input" maxLength={150} value={preheader} onChange={(e) => setPreheader(e.target.value)} />
        <small className="muted">Shown after the subject in most inboxes.</small></div>
      <div className="field"><label htmlFor="nw-b">Newsletter</label>
        <textarea id="nw-b" name="body" className="input" rows={10} maxLength={20000} value={body} onChange={(e) => setBody(e.target.value)} />
        <small className="muted">Leave a blank line between paragraphs. Start a line with # for a heading or - for a list; put **stars** around bold words; write links out in full (https://…). We add your postal address and an unsubscribe link at the end.</small></div>
      <div className="field"><label htmlFor="nw-e">Email addresses</label>
        <textarea id="nw-e" name="emails" className="input num" rows={5} value={emails} onChange={(e) => setEmails(e.target.value)} />
        <small className="muted">One per line, or separated by commas. {list.length ? `${n(list.length)} entered. ` : ""}Up to 50,000. Repeats and people who unsubscribed are left out for you.</small></div>
      <label className="check small"><input type="checkbox" name="consent" checked={consent} onChange={(e) => setConsent(e.target.checked)} /> These people agreed to get emails from my business.</label>
      <small className="muted">Nothing is charged yet. Next you see a preview and the cost, then start.</small>
    </FormDialog>
  );
}

function SenderDialog({ onClose, submit }: { onClose: () => void; submit: (v: { fromName: string; fromEmail: string; replyTo?: string; postalAddress: string }) => Promise<FormError> }) {
  const [fromName, setFromName] = useState("");
  const [fromEmail, setFromEmail] = useState("");
  const [replyTo, setReplyTo] = useState("");
  const [postalAddress, setPostal] = useState("");
  return (
    <FormDialog eyebrow="Email newsletters" title="Add a From address" verb="Ask for address" onClose={onClose}
      onSubmit={() => submit({ fromName: fromName.trim(), fromEmail: fromEmail.trim(), ...(replyTo.trim() ? { replyTo: replyTo.trim() } : {}), postalAddress: postalAddress.trim() })}>
      <div className="field"><label htmlFor="sd-n">Name people see</label>
        <input id="sd-n" name="fromName" className="input" maxLength={60} value={fromName} onChange={(e) => setFromName(e.target.value)} autoFocus /></div>
      <div className="field"><label htmlFor="sd-e">From address</label>
        <input id="sd-e" name="fromEmail" type="email" className="input" maxLength={254} value={fromEmail} onChange={(e) => setFromEmail(e.target.value)} />
        <small className="muted">On your own domain, like news@yourbusiness.com. We’ll send you the DNS records to add before we approve it.</small></div>
      <div className="field"><label htmlFor="sd-r">Replies go to (optional)</label>
        <input id="sd-r" name="replyTo" type="email" className="input" maxLength={254} value={replyTo} onChange={(e) => setReplyTo(e.target.value)} /></div>
      <div className="field"><label htmlFor="sd-p">Postal address</label>
        <input id="sd-p" name="postalAddress" className="input" maxLength={200} value={postalAddress} onChange={(e) => setPostal(e.target.value)} />
        <small className="muted">The law in many countries needs it at the foot of every marketing email.</small></div>
    </FormDialog>
  );
}
