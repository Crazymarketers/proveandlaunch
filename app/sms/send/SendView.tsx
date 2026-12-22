/**
 * Send SMS (client): the message and the numbers on one form, then the cost per network and what is left of the
 * person's allowance, then Send. "Check the cost" saves a draft campaign with the numbers (nothing is charged), so
 * the figures shown are the server's own; "Send now" starts it, and the server checks the allowance and balance
 * again before anything goes. A draft left behind can be finished or stopped from Campaigns.
 */
"use client";
import { sendPlan } from "./plan";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useRun } from "@/components/console/useRun";
import { FIELDS_GRID } from "@/components/console/FormDialog";
import type { BreakdownLine } from "@/modules/messaging";
import { smsParts } from "@/modules/messaging/parts";
import { addCampaignNumbers, campaignBreakdown, createCampaign, replyOption, startCampaign } from "../actions";
import { WarnWords } from "@/components/sms/WarnWords";
import { SenderField, senderCountry, type SenderSuggestion } from "@/components/sms/SenderField";
import type { WarnWord } from "@/modules/messaging/word-match";
import { credits, creditsDown, money, n, network, type CreditValue } from "../format";

type Sender = SenderSuggestion;
/** Most numbers on this screen; bigger lists go through Campaigns (files, pieces, scheduling). */
const QUICK_MAX = 1000;

/** Pulls phone numbers out of pasted text: any run of 7 to 16 digits, with an optional leading +. */
function numbersIn(text: string): string[] {
  return [...new Set(text.match(/\+?\d[\d ()-]{5,20}\d/g)?.map((x) => x.replace(/[ ()-]/g, "")).filter((x) => /^\+?\d{7,16}$/.test(x)) ?? [])];
}

const REPLY_HINT: Record<string, string> = {
  yes: "People can reply STOP to this sender. You can end with “Reply STOP to opt out”.",
  country: "People can’t text back in this country. For marketing, give another way to opt out, such as a link.",
  sender: "Networks don’t carry replies to a sender name. For marketing, give another way to opt out, such as a link.",
  number: "Replies to this number aren’t set up for you yet.",
};

type Ready = { id: string; lines: BreakdownLine[]; totalUcr: number; unpriced: number; balanceUcr: number; added: number; optedOut: number; invalid: number };

/** Renders the form, then the check, then hands over to the campaign page once sent. */
export function SendView({ senders, transactionalOn, balanceUcr, allowance, canTopUp, warnWords = [], creditValue = null }: {
  senders: Sender[]; transactionalOn: boolean; balanceUcr: number; canTopUp: boolean; warnWords?: WarnWord[]; creditValue?: CreditValue;
  allowance: { kind: string; leftUcr: number | null };
}) {
  const router = useRouter();
  const { run } = useRun();
  const [f, setF] = useState({ sender: senders[0]?.sender ?? "", class: "marketing", text: "", numbers: "", consent: false });
  const [reply, setReply] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ text: string; field?: string } | null>(null);
  const [ready, setReady] = useState<Ready | null>(null);
  // Any sender name may be typed (owner, 22 Dec 2026); registered names are suggestions.
  const sender = f.sender.trim();
  const country = senderCountry(sender, senders);
  const txnOk = transactionalOn;
  const list = numbersIn(f.numbers);
  const { parts, encoding } = smsParts(f.text || " ");
  useEffect(() => {
    let live = true;
    if (sender) replyOption({ sender, country }).then((r) => { if (live && r.ok) setReply(r.data); }).catch(() => undefined);
    return () => { live = false; };
  }, [sender, country]);
  // A change to the message or the list makes the checked cost stale, so it has to be checked again.
  const edit = (patch: Partial<typeof f>) => { setF({ ...f, ...patch }); setReady(null); };

  async function check() {
    setError(null);
    if (!sender) return setError({ text: "Type the sender name people will see.", field: "sender" });
    if (!f.text.trim()) return setError({ text: "Write the message.", field: "text" });
    if (!list.length) return setError({ text: "Add at least one phone number.", field: "numbers" });
    if (list.length > QUICK_MAX) return setError({ text: `Send to up to ${n(QUICK_MAX)} numbers here. For more, use Campaigns.`, field: "numbers" });
    if (!f.consent) return setError({ text: "Confirm that these people agreed to get texts from you.", field: "consent" });
    setBusy("Checking the cost…");
    let id = "";
    const stamp = new Date().toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    let field: string | undefined;
    let err = await run(createCampaign({ name: `Quick send ${stamp}`, sender, class: f.class === "transactional" && txnOk ? "transactional" : "marketing", text: f.text }),
      { onOk: (r) => { id = String((r.data as { campaign?: { id: string } } | undefined)?.campaign?.id ?? ""); }, onFail: (r) => { field = r.field; } });
    if (err || !id) { setBusy(null); return setError({ text: err ?? "That didn’t go through. Try again.", field }); }
    let tally = { added: 0, optedOut: 0, invalid: 0 };
    err = await run(addCampaignNumbers({ campaignId: id, numbers: list, consent: true }), { onOk: (r) => { tally = r.data as typeof tally; } });
    if (err) { setBusy(null); return setError({ text: `${err} Your message was saved as a draft under Campaigns.` }); }
    const b = await campaignBreakdown({ campaignId: id });
    setBusy(null);
    if (!b.ok) return setError({ text: b.error });
    setReady({ id, ...(b.data as Omit<Ready, "id" | "added" | "optedOut" | "invalid">), ...tally });
  }

  async function send() {
    if (!ready) return;
    setError(null); setBusy("Sending…");
    const err = await run(startCampaign({ campaignId: ready.id }));
    setBusy(null);
    if (err) return setError({ text: err });
    router.push(`/sms/campaigns/${ready.id}`);
  }

  const left = allowance.leftUcr;
  const over = ready && (ready.totalUcr > ready.balanceUcr || (left !== null && ready.totalUcr > left));
  const plan = ready ? sendPlan(ready.lines, left) : null;
  const invalid = (k: string) => (error?.field === k ? { "aria-invalid": true as const, "aria-describedby": "sd-err" } : {});
  return (
    <div className="split">
      <section className="panel" aria-labelledby="sd-h"><div className="panel-h"><h2 className="h2" id="sd-h">Message</h2></div>
        <div className="stack s16 pad">
          <div style={FIELDS_GRID}>
            <SenderField id="sd-s" value={f.sender} suggestions={senders} invalid={error?.field === "sender"} onChange={(v) => edit({ sender: v })} />
            <div className="field"><label htmlFor="sd-k">Type of message</label><select id="sd-k" className="select" value={txnOk ? f.class : "marketing"} onChange={(e) => edit({ class: e.target.value })}>
              <option value="marketing">Marketing</option>{txnOk && <option value="transactional">Transactional (alerts, reminders)</option>}</select></div>
          </div>
          <div className="field"><label htmlFor="sd-t">Message</label>
            <textarea id="sd-t" className="input" rows={5} maxLength={1530} value={f.text} onChange={(e) => edit({ text: e.target.value })} {...invalid("text")} />
            <small className="muted" aria-live="polite"><span className="num">{f.text.length}</span> characters · <span className="num">{f.text ? parts : 0}</span> {parts === 1 ? "part" : "parts"} each · {encoding === "gsm7" ? "standard characters" : "special characters (fewer letters per part)"}</small></div>
          <WarnWords text={f.text} sender={sender} words={warnWords} country={country} />
          {f.class === "marketing" && reply && <p className="notice small">{REPLY_HINT[reply]}</p>}
          <div className="field"><label htmlFor="sd-n">Phone numbers</label>
            <textarea id="sd-n" className="input" rows={5} value={f.numbers} onChange={(e) => edit({ numbers: e.target.value })} placeholder={"08031234567\n+2348031234567"} aria-describedby="sd-nh" {...invalid("numbers")} />
            <small className="muted" id="sd-nh" aria-live="polite"><span className="num">{n(list.length)}</span> {list.length === 1 ? "number" : "numbers"} found · up to {n(QUICK_MAX)} · local numbers like 0803… are read as Nigerian</small></div>
          <label className="check small"><input type="checkbox" checked={f.consent} onChange={(e) => edit({ consent: e.target.checked })} {...invalid("consent")} /> These people agreed to get texts from us.</label>
          <p className="small muted">People who opted out are left out for you, and never charged.</p>
          {error && <p className="notice alert small" role="alert" id="sd-err">{error.text}</p>}
          <div aria-live="polite" className="small muted">{busy}</div>
          <div><button type="button" className={ready ? "btn ghost" : "btn lime"} onClick={check} disabled={!!busy}>{ready ? "Check the cost again" : "Check the cost"}</button></div>
        </div>
      </section>
      <section className="panel" aria-labelledby="sd-c"><div className="panel-h"><h2 className="h2" id="sd-c">Cost</h2></div>
        <div className="stack s16 pad">
          <div className="kv"><span>{allowance.kind === "owner" ? "Business credits" : "Your allowance left"}</span>
            <b className="num">{allowance.kind === "owner" || left === null ? creditsDown(balanceUcr) : creditsDown(left)}{money(allowance.kind === "owner" || left === null ? balanceUcr : left, creditValue) && <small className="muted"> ≈ {money(allowance.kind === "owner" || left === null ? balanceUcr : left, creditValue)}</small>}</b></div>
          {ready ? <>
            <div className="tbl-wrap" role="region" aria-label="Cost per network" tabIndex={0}><table className="tbl"><thead><tr><th>Network</th><th className="r">Numbers</th><th className="r">Cost</th></tr></thead><tbody>
              {ready.lines.map((l) => <tr key={l.country + l.network}><td>{network(l.network)} <span className="muted small">{l.country}</span></td><td className="r num">{n(l.numbers)}</td><td className="r num">{l.costUcr === null ? "No price" : credits(l.costUcr)}</td></tr>)}
            </tbody></table></div>
            <div className="kv"><span>Total</span><b className="num">{credits(ready.totalUcr)} credits{money(ready.totalUcr, creditValue) && <small className="muted"> ≈ {money(ready.totalUcr, creditValue)}</small>}</b></div>
            {(ready.optedOut > 0 || ready.invalid > 0) && <p className="small muted">{n(ready.optedOut)} opted out and {n(ready.invalid)} not valid were left out.</p>}
            {plan?.note && <p className="notice small">{plan.note}</p>}
            {over && <p className="notice alert small" role="alert">{ready.totalUcr > ready.balanceUcr ? (canTopUp ? "That’s more than your business has. Top up in Billing first." : "That’s more than your business has. Ask the owner to top up.") : "That’s more than your allowance has left. Remove some numbers, or ask the owner for more."}</p>}
            <div><button type="button" className="btn lime" onClick={send} disabled={!!busy || !!over || !plan?.canSend}>{busy === "Sending…" ? "Sending…" : `Send to ${n(plan?.going ?? 0)} ${plan?.going === 1 ? "number" : "numbers"}`}</button></div>
          </> : <div className="empty"><b className="h2">Check the cost first</b><span className="small">You’ll see the count and cost per network before anything is sent.</span></div>}
        </div>
      </section>
    </div>
  );
}
