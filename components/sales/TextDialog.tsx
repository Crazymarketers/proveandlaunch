/**
 * Design: the shared "Text" dialog (Sales Floor, Inbox, Meetings). Texts go only to people who agreed to them: without
 * consent on record the dialog asks the rep to record it first (they said yes on a call or in a reply). The server
 * checks consent again and adds "Reply STOP to opt out." to every text. Sending a text later isn't offered yet.
 */
"use client";
import { useState } from "react";
import { Modal } from "./Modal";
import { useRun } from "@/components/console/useRun";
import { recordSmsConsent, sendConsentedText } from "@/app/sales/workspace-actions";

const TONES = ["Friendly", "Professional", "Direct", "Casual"];
const TEMPLATE: Record<string, string> = {
  Friendly: "Hi {f}, it’s {me} from {biz}. Great speaking earlier. Is a 15-minute chat this week good for you?",
  Professional: "Hello {f}, this is {me} at {biz}, following up on our conversation. Would a short call this week work?",
  Direct: "{f}, {me} from {biz}. Do you have 15 minutes this week to talk next steps?",
  Casual: "Hey {f}! {me} here from {biz}. Free for a quick chat this week?",
};
const STOP = "Reply STOP to opt out.";
/** How a person can agree to texts, as in products/launch/sales CONSENT_HOW_LABEL (a client file can't import the server module). */
const HOW: [string, string][] = [["call", "On a call"], ["text_reply", "Replied to a text"], ["email", "By email"], ["web_form", "On a web form"], ["in_writing", "In writing"]];

/** Characters and texts (GSM 160/153, otherwise 70/67), counting the opt-out line the server adds. */
function count(b: string) {
  const full = b.toLowerCase().includes("reply stop") ? b : `${b}\n\n${STOP}`;
  const plain = !/[^\n\r -~£€éèàñäöü]/.test(full), n = full.length, one = plain ? 160 : 70, many = plain ? 153 : 67, k = n <= one ? 1 : Math.ceil(n / many);
  return { n, k };
}

/** Text a lead. Without consent on record the rep records it first; the server checks it again and adds the opt-out line. */
export function TextDialog({ open, onClose, lead, consent, me, business }: {
  open: boolean; onClose: () => void; lead: { id: string; name: string; company: string } | null; consent: boolean; me: string; business: string;
}) {
  const { run, pending } = useRun();
  const [tone, setTone] = useState("Friendly");
  const [body, setBody] = useState("");
  const [err, setErr] = useState("");
  const [agreed, setAgreed] = useState(consent);
  const [how, setHow] = useState("");
  const [words, setWords] = useState("");
  const [was, setWas] = useState(open);
  const fill = (t: string) => TEMPLATE[t].replace("{f}", (lead?.name ?? "").split(" ")[0]).replace("{me}", me.split(" ")[0]).replace("{biz}", business);
  if (open !== was) { setWas(open); if (open) { setTone("Friendly"); setBody(fill("Friendly")); setErr(""); setAgreed(consent); } }
  if (!lead) return null;
  const c = count(body);

  async function record() {
    if (!how) { setErr("Say how they agreed to texts."); return; }
    const e = await run(recordSmsConsent({ leadId: lead!.id, consent: true, how: how as "call", words: words.trim() || undefined }), { onOk: () => setAgreed(true) });
    if (e) setErr(e);
  }
  async function send() {
    if (!body.trim()) { setErr("Write a message first."); return; }
    const e = await run(sendConsentedText({ leadId: lead!.id, body }), { onOk: () => onClose() });
    if (e) setErr(e);
  }
  return (
    <Modal open={open} onClose={onClose} eyebrow={`Text message · ${lead.company}`} title={`Text ${lead.name}`}
      foot={<span className="tiny muted">Every text ends with “{STOP}”</span>}
      actions={<><button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
        <button type="button" className="btn" onClick={send} disabled={pending || !agreed} aria-busy={pending}>Send text</button></>}>
      {agreed
        ? <div className="notice small"><span>SMS consent is on record. Sends from your business number; replies show on the lead. “STOP” opts them out of texts automatically.</span></div>
        : <>
            <div className="notice alert small"><span className="grow"><b>No SMS consent on record.</b> Texts only go to people who agreed to them. If {lead.name.split(" ")[0]} said yes, record how, so your business can show it later.</span></div>
            <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
              <div className="field" style={{ flex: "1 1 160px" }}><label htmlFor="cHow">How they agreed</label>
                <select id="cHow" className="select" value={how} onChange={(e) => { setHow(e.target.value); setErr(""); }}><option value="">Pick one</option>{HOW.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
              <div className="field" style={{ flex: "2 1 220px" }}><label htmlFor="cWords">Their words (optional)</label>
                <input id="cWords" className="input" maxLength={500} value={words} onChange={(e) => setWords(e.target.value)} placeholder="Yes, text me the times" /></div>
              <button type="button" className="btn sm" onClick={record} disabled={pending}>Record their consent</button>
            </div>
          </>}
      <div className="field"><span className="flabel">Tone</span><div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
        {TONES.map((t) => <button key={t} type="button" className={"chip" + (tone === t ? " on" : "")} aria-pressed={tone === t} onClick={() => { setTone(t); setBody(fill(t)); }}>{t}</button>)}
      </div></div>
      <div className="field"><label htmlFor="txb">Message</label>
        <textarea id="txb" className="textarea" style={{ minHeight: 90 }} value={body} maxLength={1000} onChange={(e) => { setBody(e.target.value); setErr(""); }} />
        <span className={"tiny" + (c.k > 1 ? "" : " muted")}>{c.n} characters with the opt-out line · {c.k === 1 ? "1 text" : `sends as ${c.k} texts`}</span></div>
      {err && <p className="ferr" role="alert">{err}</p>}
    </Modal>
  );
}
