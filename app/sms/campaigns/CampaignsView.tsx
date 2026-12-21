/**
 * Marketing SMS campaigns (client): the list, and step 1 of a new campaign (name, sender, type, message). The message
 * box counts parts as the gateway will (modules/messaging/parts.ts), so the parts shown are the parts charged, and says
 * whether "Reply STOP" can work for that sender in that country. Saving makes a draft; numbers and Send come next.
 */
"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useRun } from "@/components/console/useRun";
import { FIELDS_GRID, FormDialog, type FormError } from "@/components/console/FormDialog";
import type { CampaignView } from "@/modules/messaging";
import { smsParts } from "@/modules/messaging/parts";
import { WarnWords } from "@/components/sms/WarnWords";
import type { WarnWord } from "@/modules/messaging/word-match";
import { createCampaign, replyOption } from "../actions";
import { campaignState, n } from "../format";

type Sender = { sender: string; country: string; transactional: boolean };

/** Renders the campaigns page. */
export function CampaignsView({ campaigns, senders, transactionalOn, openNew, manage, warnWords = [] }: {
  campaigns: CampaignView[]; senders: Sender[]; transactionalOn: boolean; openNew: boolean; manage: boolean; warnWords?: WarnWord[];
}) {
  const [compose, setCompose] = useState(openNew && senders.length > 0);
  const canSend = senders.length > 0;
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS</span><h1 className="display d-m">Campaigns</h1>
        <p className="lede">Write the message, add your numbers, see the cost per network, then send. Nothing is charged until it goes.</p></div>
        <div className="ph-r">{canSend ? <button type="button" className="btn lime" onClick={() => setCompose(true)}>New campaign</button>
          : manage && <Link className="btn lime" href="/sms/senders">Request a sender name</Link>}</div></div>
      {campaigns.length ? <>
        <div className="tbl-wrap wide-only" role="region" aria-label="Campaigns" tabIndex={0}><table className="tbl"><thead><tr><th>Campaign</th><th>Status</th><th className="r">Numbers</th><th className="r">Sent</th><th className="r">Refused</th><th>Created</th></tr></thead><tbody>
          {campaigns.map((c) => { const [label, tag] = campaignState(c); return (
            <tr key={c.id}><td><Link href={`/sms/campaigns/${c.id}`}><b className="small">{c.name}</b></Link>{c.repeatEvery && c.repeatNextAt ? <span className="tag" style={{ marginLeft: 6 }}>Repeats</span> : null}{c.sensitive ? <span className="tag" style={{ marginLeft: 6 }}>Sensitive</span> : null}<small><span className="num">{c.sender}</span> · {c.class === "transactional" ? "Transactional" : "Marketing"} · {c.parts} {c.parts === 1 ? "part" : "parts"}</small></td>
              <td><span className={"tag " + tag}>{label}</span></td><td className="r num">{n(c.recipients)}</td><td className="r num">{n(c.accepted)}</td><td className="r num">{n(c.refused)}</td>
              <td className="small">{new Date(c.createdAt).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}</td></tr>); })}
        </tbody></table></div>
        <section className="panel narrow-only" aria-label="Campaigns"><div className="list">{campaigns.map((c) => { const [label, tag] = campaignState(c); return (
          <Link className="li" key={c.id} href={`/sms/campaigns/${c.id}`}><span className="grow"><b className="small">{c.name}</b><small>{n(c.recipients)} numbers · {n(c.accepted)} sent</small></span><span className={"tag " + tag}>{label}</span></Link>); })}</div></section>
      </> : <section className="panel empty"><h2 className="h2">No campaigns yet</h2>
        <span className="small">{canSend ? "Start with the message. You’ll add numbers and see the cost before anything is sent." : "Every text goes out under a sender name we approved for you. Ask for one first."}</span>
        {canSend ? <button type="button" className="btn ghost" onClick={() => setCompose(true)}>New campaign</button> : <Link className="btn ghost" href="/sms/senders">Request a sender name</Link>}</section>}
      {compose && <Compose senders={senders} transactionalOn={transactionalOn} warnWords={warnWords} onClose={() => setCompose(false)} />}
    </div>
  );
}

const REPLY_HINT: Record<string, string> = {
  yes: "People can reply STOP to this sender. End the message with how to opt out, like “Reply STOP to opt out”.",
  country: "People can’t text back in this country. Give another way to opt out, such as a link.",
  sender: "Networks don’t carry replies to a sender name. Give another way to opt out, such as a link.",
  number: "Replies to this number aren’t set up for you yet. Give another way to opt out, such as a link.",
};

function Compose({ senders, transactionalOn, warnWords, onClose }: { senders: Sender[]; transactionalOn: boolean; warnWords: WarnWord[]; onClose: () => void }) {
  const router = useRouter();
  const { run } = useRun();
  const [f, setF] = useState({ name: "", sender: `${senders[0].sender}|${senders[0].country}`, class: "marketing", text: "", sensitive: false });
  const [reply, setReply] = useState<string | null>(null);
  const [sender, country] = f.sender.split("|");
  const s = senders.find((x) => x.sender === sender && x.country === country)!;
  const txnOk = transactionalOn && s.transactional;
  const { parts, encoding } = smsParts(f.text || " ");
  useEffect(() => {
    let live = true;
    replyOption({ sender, country }).then((r) => { if (live && r.ok) setReply(r.data); }).catch(() => undefined);
    return () => { live = false; };
  }, [sender, country]);
  const go = async (): Promise<FormError> => {
    if (!f.name.trim()) return { error: "Give the campaign a name.", field: "name" };
    if (!f.text.trim()) return { error: "Write the message.", field: "text" };
    let id = "", field: string | undefined;
    const err = await run(createCampaign({ name: f.name.trim(), sender, class: f.class === "transactional" && txnOk ? "transactional" : "marketing", text: f.text, sensitive: f.sensitive }),
      { onOk: (r) => { id = String((r.data as { campaign?: { id: string } } | undefined)?.campaign?.id ?? ""); }, onFail: (r) => { field = r.field; } });
    if (err) return { error: err, field };
    if (id) router.push(`/sms/campaigns/${id}`);
  };
  return (
    <FormDialog eyebrow="New campaign · 1 of 3" title="Write the message" verb="Save and add numbers" wide onClose={onClose} onSubmit={go}>
      <div style={FIELDS_GRID}>
        <div className="field"><label htmlFor="nc-n">Campaign name</label><input id="nc-n" name="name" className="input" maxLength={80} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /><small className="muted">Only your team sees it.</small></div>
        <div className="field"><label htmlFor="nc-s">Sender name</label><select id="nc-s" name="sender" className="select" value={f.sender} onChange={(e) => setF({ ...f, sender: e.target.value })}>
          {senders.map((x) => <option key={x.sender + x.country} value={`${x.sender}|${x.country}`}>{x.sender} ({x.country})</option>)}</select></div>
        <div className="field"><label htmlFor="nc-k">Type of message</label><select id="nc-k" name="class" className="select" value={txnOk ? f.class : "marketing"} onChange={(e) => setF({ ...f, class: e.target.value })}>
          <option value="marketing">Marketing</option>{txnOk && <option value="transactional">Transactional (alerts, receipts)</option>}</select>
          <small className="muted">{txnOk ? "Transactional reaches Do-Not-Disturb numbers; use it only for alerts and receipts." : "Marketing only: transactional needs your business and this sender approved with documents."}</small></div>
      </div>
      <div className="field"><label htmlFor="nc-t">Message</label>
        <textarea id="nc-t" name="text" className="input" rows={5} maxLength={1530} value={f.text} onChange={(e) => setF({ ...f, text: e.target.value })} aria-describedby="nc-tc" />
        <small className="muted" id="nc-tc" aria-live="polite"><span className="num">{f.text.length}</span> characters · <span className="num">{f.text ? parts : 0}</span> {parts === 1 ? "part" : "parts"} · {encoding === "gsm7" ? "standard characters" : "special characters (fewer letters per part)"}</small></div>
      <WarnWords text={f.text} sender={sender} words={warnWords} country={country} />
      {f.class === "marketing" && reply && <p className="notice small">{REPLY_HINT[reply]}</p>}
      {/* Sensitive (0099): only the owner and the maker can read the text later. Can't be changed once saved. */}
      <label className="check small"><input type="checkbox" name="sensitive" checked={f.sensitive} onChange={(e) => setF({ ...f, sensitive: e.target.checked })} />
        <span><b>Sensitive message</b> (salaries, account details). Only the owner and you can read the text in reports later. This can’t be changed after saving.</span></label>
    </FormDialog>
  );
}
