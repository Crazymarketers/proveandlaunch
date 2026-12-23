/**
 * Send SMS (client). The owner's layout (22 Dec 2026): who gets it, either numbers typed with commas or Bulk (a CSV,
 * Excel or text file, or groups from the address book); then the message; then Send now, or a time for it; and more
 * messages can be added, each with its own time. Nothing else on the page.
 *
 * "Check the cost" saves one draft campaign per message with the same people (nothing is charged), so the count and
 * cost per network shown are the server's own (owner's earlier rule: see the cost before Send). Send starts each one,
 * now or at its time; the server checks sender, consent, opt-outs, allowance and balance again before anything goes.
 * Drafts left behind can be finished or stopped from Campaigns.
 */
"use client";
import { combineLines, estimateLines, scheduleProblem, sendPlan, typedNumbers, type CostLine, type When } from "./plan";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useRun } from "@/components/console/useRun";
import { FIELDS_GRID } from "@/components/console/FormDialog";
import { smsParts } from "@/products/messaging/messaging/parts";
import { addCampaignNumbers, addGroupsToCampaign, campaignBreakdown, createCampaign, replyOption, startCampaign } from "../actions";
import { WarnWords } from "@/components/sms/WarnWords";
import { SenderField, senderCountry, type SenderSuggestion } from "@/components/sms/SenderField";
import { readNumbersFile, type NumbersFile } from "@/components/sms/numbersFile";
import { SlidePuzzle } from "@/components/sms/SlidePuzzle";
import type { WarnWord } from "@/products/messaging/messaging/word-match";
import { normaliseMsisdn, numberPlace } from "@/products/messaging/messaging/numbers";
import type { SendPrices } from "@/products/messaging/messaging";
import { credits, creditsDown, money, n, network, type CreditValue } from "../format";

/** Numbers sent to the server in one go: the most one call takes (CAMPAIGN_UPLOAD_CHUNK). */
const CHUNK = 50_000;
/** Most messages on one send. Each is its own campaign; more belongs on Campaigns. */
const MAX_MESSAGES = 5;
/** Most address-book groups at once, the server's own limit. */
const MAX_GROUPS = 20;

/** Fieldsets group their fields for screen readers without drawing a box (the design has none). */
const PLAIN = { border: 0, padding: 0, margin: 0 } as const;

/** An address-book group the person can pick. */
export type PickGroup = { id: string; name: string; size: number; networks: Record<string, number> };

/** Plain words beside every cost on this page (owner, 22 Dec 2026). */
const DND_NOTE = "SMS rates may vary because of DND numbers: numbers on the Do-Not-Disturb list are left out when the texts go, and aren’t charged, so the final cost can differ.";

/** Numbers per network for the estimate: Nigeria's networks by prefix, and "abroad" for numbers elsewhere. */
function perNetwork(list: readonly string[], groups: readonly PickGroup[]): Record<string, number> {
  const out: Record<string, number> = {};
  const seen = new Set<string>();
  for (const raw of list) {
    const m = normaliseMsisdn(raw);
    if (!m || seen.has(m)) continue;
    seen.add(m);
    const p = numberPlace(m), k = p.country === "NG" ? p.network : "abroad";
    out[k] = (out[k] ?? 0) + 1;
  }
  for (const g of groups) for (const [k, v] of Object.entries(g.networks)) out[k] = (out[k] ?? 0) + v;
  return out;
}

const REPLY_HINT: Record<string, string> = {
  yes: "People can reply STOP to this sender. You can end with “Reply STOP to opt out”.",
  country: "People can’t text back in this country. For marketing, give another way to opt out, such as a link.",
  sender: "Networks don’t carry replies to a sender name. For marketing, give another way to opt out, such as a link.",
  number: "Replies to this number aren’t set up for you yet.",
};

type Message = { text: string } & When;
type Ready = { ids: string[]; lines: CostLine[]; totalUcr: number; balanceUcr: number; optedOut: number; invalid: number };

/** Renders the form, then the cost, then hands over to Campaigns once sent. */
export function SendView({ senders, groups, prices, transactionalOn, balanceUcr, allowance, canTopUp, warnWords = [], creditValue = null }: {
  senders: SenderSuggestion[]; groups: PickGroup[]; prices: SendPrices; transactionalOn: boolean; balanceUcr: number; canTopUp: boolean; warnWords?: WarnWord[];
  creditValue?: CreditValue; allowance: { kind: string; leftUcr: number | null };
}) {
  const router = useRouter();
  const { run } = useRun();
  const [sender, setSender] = useState(senders[0]?.sender ?? "");
  const [kind, setKind] = useState("marketing");
  const [mode, setMode] = useState<"typed" | "bulk">("typed");
  const [typed, setTyped] = useState("");
  const [file, setFile] = useState<NumbersFile | null>(null);
  const [fileNote, setFileNote] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [messages, setMessages] = useState<Message[]>([{ text: "", when: "now", at: "" }]);
  const [consent, setConsent] = useState(false);
  const [reply, setReply] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ text: string; field?: string } | null>(null);
  const [ready, setReady] = useState<Ready | null>(null);
  const name = sender.trim();
  const country = senderCountry(name, senders);
  const cls = kind === "transactional" && transactionalOn ? "transactional" : "marketing";
  const typedList = typedNumbers(typed);
  const fileList = file?.numbers ?? [];
  const groupCount = groups.filter((g) => picked.includes(g.id)).reduce((a, g) => a + g.size, 0);
  const people = mode === "typed" ? typedList.length : fileList.length + groupCount;
  // The live estimate, shown until the check replaces it with the server's own figures.
  const est = estimateLines(perNetwork(mode === "typed" ? typedList : fileList, mode === "bulk" ? groups.filter((g) => picked.includes(g.id)) : []),
    messages.map((m) => (m.text ? smsParts(m.text).parts : 1)), prices[cls]);
  useEffect(() => {
    let live = true;
    if (name) replyOption({ sender: name, country }).then((r) => { if (live && r.ok) setReply(r.data); }).catch(() => undefined);
    return () => { live = false; };
  }, [name, country]);
  // Any change makes the checked cost stale, so it has to be checked again.
  const stale = <T,>(set: (v: T) => void) => (v: T) => { set(v); setReady(null); };
  const setMsg = (i: number, patch: Partial<Message>) => { setMessages(messages.map((m, j) => (j === i ? { ...m, ...patch } : m))); setReady(null); };

  async function chooseFile(f: File | undefined) {
    setReady(null); setFileNote(null); setFile(null);
    if (!f) return;
    try {
      const got = await readNumbersFile(f);
      if (!got.numbers.length) return setFileNote("We found no phone numbers in that file. Check it has a column of numbers.");
      setFile(got);
    } catch (e) { setFileNote((e as Error).message || "We couldn’t read that file. Save it as CSV and try again."); }
  }

  async function check() {
    setError(null);
    if (!name) return setError({ text: "Type the sender name people will see.", field: "sender" });
    if (!people) return setError({ text: mode === "typed" ? "Type at least one phone number." : "Choose a file or a group from your address book.", field: "numbers" });
    for (let i = 0; i < messages.length; i++) {
      if (!messages[i].text.trim()) return setError({ text: messages.length > 1 ? `Write message ${i + 1}.` : "Write the message.", field: `text-${i}` });
      const p = scheduleProblem(messages[i]);
      if (p) return setError({ text: messages.length > 1 ? `Message ${i + 1}: ${p}` : p, field: `at-${i}` });
    }
    if (!consent) return setError({ text: "Confirm that these people agreed to get texts from you.", field: "consent" });
    const stamp = new Date().toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    const ids: string[] = [], perMessage: CostLine[][] = [];
    let total = 0, balance = 0, optedOut = 0, invalid = 0;
    for (let i = 0; i < messages.length; i++) {
      setBusy(messages.length > 1 ? `Checking message ${i + 1} of ${messages.length}…` : "Checking the cost…");
      let id = "", field: string | undefined;
      const err = await run(createCampaign({ name: `Send SMS ${stamp}${messages.length > 1 ? ` (${i + 1})` : ""}`, sender: name, class: cls, text: messages[i].text }),
        { onOk: (r) => { id = String((r.data as { campaign?: { id: string } } | undefined)?.campaign?.id ?? ""); }, onFail: (r) => { field = r.field === "text" ? `text-${i}` : r.field; } });
      if (err || !id) { setBusy(null); return setError({ text: err ?? "That didn’t go through. Try again.", field }); }
      ids.push(id);
      const list = mode === "typed" ? typedList : fileList;
      for (let at = 0; at < list.length; at += CHUNK) {
        let tally = { optedOut: 0, invalid: 0 };
        const e = await run(addCampaignNumbers({ campaignId: id, numbers: list.slice(at, at + CHUNK), consent: true }), { onOk: (r) => { tally = r.data as typeof tally; } });
        if (e) { setBusy(null); return setError({ text: `${e} What you wrote was saved as a draft under Campaigns.` }); }
        if (i === 0) { optedOut += tally.optedOut; invalid += tally.invalid; }
      }
      if (mode === "bulk" && picked.length) {
        let tally = { optedOut: 0 };
        const e = await run(addGroupsToCampaign({ campaignId: id, groupIds: picked, consent: true }), { onOk: (r) => { tally = r.data as typeof tally; } });
        if (e) { setBusy(null); return setError({ text: `${e} What you wrote was saved as a draft under Campaigns.` }); }
        if (i === 0) optedOut += tally.optedOut;
      }
      const b = await campaignBreakdown({ campaignId: id });
      if (!b.ok) { setBusy(null); return setError({ text: b.error }); }
      const d = b.data as { lines: CostLine[]; totalUcr: number; balanceUcr: number };
      perMessage.push(d.lines); total += d.totalUcr; balance = d.balanceUcr;
    }
    setBusy(null);
    setReady({ ids, lines: combineLines(perMessage), totalUcr: total, balanceUcr: balance, optedOut, invalid });
  }

  async function send() {
    if (!ready) return;
    setError(null);
    for (let i = 0; i < ready.ids.length; i++) {
      setBusy(ready.ids.length > 1 ? `Sending message ${i + 1} of ${ready.ids.length}…` : "Sending…");
      const m = messages[i];
      const err = await run(startCampaign({ campaignId: ready.ids[i], ...(m.when === "later" ? { startAt: new Date(m.at).toISOString() } : {}) }));
      if (err) {
        setBusy(null);
        return setError({ text: i ? `${err} Messages before ${i + 1} are on their way; the rest are drafts under Campaigns.` : err });
      }
    }
    setBusy(null);
    router.push(ready.ids.length === 1 ? `/sms/campaigns/${ready.ids[0]}` : "/sms/campaigns");
  }

  const left = allowance.leftUcr;
  const over = ready && (ready.totalUcr > ready.balanceUcr || (left !== null && ready.totalUcr > left));
  const plan = ready ? sendPlan(ready.lines, left) : null;
  const anyLater = messages.some((m) => m.when === "later");
  const invalidOn = (k: string) => (error?.field === k ? { "aria-invalid": true as const, "aria-describedby": "sd-err" } : {});
  return (
    <div className="split">
      <section className="panel" aria-labelledby="sd-h"><div className="panel-h"><h2 className="h2" id="sd-h">Message</h2></div>
        <div className="stack s16 pad">
          <div style={FIELDS_GRID}>
            <SenderField id="sd-s" value={sender} suggestions={senders} invalid={error?.field === "sender"} onChange={stale(setSender)} />
            {transactionalOn && <div className="field"><label htmlFor="sd-k">Type of message</label><select id="sd-k" className="select" value={kind} onChange={(e) => { setKind(e.target.value); setReady(null); }}>
              <option value="marketing">Marketing</option><option value="transactional">Transactional (alerts, reminders)</option></select></div>}
          </div>

          <fieldset className="stack s8" style={PLAIN}><legend className="flabel">Who gets it</legend>
            <div className="seg" role="group" aria-label="How you add numbers" style={{ alignSelf: "flex-start" }}>
              <button type="button" className={mode === "typed" ? "on" : ""} aria-pressed={mode === "typed"} onClick={() => { setMode("typed"); setReady(null); }}>Type numbers</button>
              <button type="button" className={mode === "bulk" ? "on" : ""} aria-pressed={mode === "bulk"} onClick={() => { setMode("bulk"); setReady(null); }}>Bulk</button>
            </div>
            {mode === "typed" ? <div className="field"><label htmlFor="sd-n">Phone numbers, separated by commas</label>
              <textarea id="sd-n" className="input" rows={3} value={typed} onChange={(e) => { setTyped(e.target.value); setReady(null); }} placeholder="08031234567, 08051234567, +2348061234567" aria-describedby="sd-nh" {...invalidOn("numbers")} />
              <small className="muted" id="sd-nh" aria-live="polite"><span className="num">{n(typedList.length)}</span> {typedList.length === 1 ? "number" : "numbers"} · local numbers like 0803… are read as Nigerian</small></div>
            : <div className="stack s12">
              <div className="field"><label htmlFor="sd-f">Upload a file</label>
                <input id="sd-f" type="file" className="input" accept=".csv,.xlsx,.txt,text/csv,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={(e) => void chooseFile(e.target.files?.[0])} aria-describedby="sd-fh" {...invalidOn("numbers")} />
                <small className="muted" id="sd-fh" aria-live="polite">{file ? <><span className="num">{n(file.numbers.length)}</span> numbers in {file.name}</> : "CSV, Excel (.xlsx) or text. We read the phone numbers and skip the rest."}</small>
                {fileNote && <p className="notice alert small" role="alert">{fileNote}</p>}</div>
              <div className="field"><span className="flabel">Or choose from your address book</span>
                {groups.length ? <div className="stack s4" role="group" aria-label="Address book groups">{groups.map((g) => (
                  <label key={g.id} className="check small"><input type="checkbox" checked={picked.includes(g.id)} disabled={!picked.includes(g.id) && picked.length >= MAX_GROUPS}
                    onChange={(e) => { setPicked(e.target.checked ? [...picked, g.id] : picked.filter((x) => x !== g.id)); setReady(null); }} /> {g.name} <span className="muted num">{n(g.size)}</span></label>))}</div>
                : <small className="muted">Your address book is empty. Add groups under <a href="/sms/contacts">Address book</a>.</small>}</div>
              <small className="muted" aria-live="polite"><span className="num">{n(people)}</span> {people === 1 ? "number" : "numbers"} chosen{picked.length && file ? " (repeats are sent once)" : ""}</small>
            </div>}
          </fieldset>

          {messages.map((m, i) => {
            const { parts, encoding } = smsParts(m.text || " ");
            return (
              <fieldset key={i} className="stack s8" style={PLAIN}><legend className="flabel">{messages.length > 1 ? `Message ${i + 1}` : "Your message"}</legend>
                <div className="field"><label htmlFor={`sd-t${i}`} className="sr-only">Message {i + 1}</label>
                  <textarea id={`sd-t${i}`} className="input" rows={4} maxLength={1530} value={m.text} onChange={(e) => setMsg(i, { text: e.target.value })} placeholder="Type your message" {...invalidOn(`text-${i}`)} />
                  <small className="muted" aria-live="polite"><span className="num">{m.text.length}</span> characters · <span className="num">{m.text ? parts : 0}</span> {parts === 1 ? "part" : "parts"} each · {encoding === "gsm7" ? "standard characters" : "special characters (fewer letters per part)"}</small></div>
                <WarnWords text={m.text} sender={name} words={warnWords} country={country} />
                <div className="seg" role="group" aria-label={`When message ${i + 1} goes`} style={{ alignSelf: "flex-start" }}>
                  <button type="button" className={m.when === "now" ? "on" : ""} aria-pressed={m.when === "now"} onClick={() => setMsg(i, { when: "now" })}>Send now</button>
                  <button type="button" className={m.when === "later" ? "on" : ""} aria-pressed={m.when === "later"} onClick={() => setMsg(i, { when: "later" })}>Schedule</button>
                </div>
                {m.when === "later" && <div className="field"><label htmlFor={`sd-a${i}`}>Send on</label>
                  <input id={`sd-a${i}`} type="datetime-local" className="input" value={m.at} onChange={(e) => setMsg(i, { at: e.target.value })} {...invalidOn(`at-${i}`)} /></div>}
                {messages.length > 1 && <div><button type="button" className="btn ghost sm" onClick={() => { setMessages(messages.filter((_, j) => j !== i)); setReady(null); }}>Remove message {i + 1}</button></div>}
              </fieldset>
            );
          })}
          {messages.length < MAX_MESSAGES && <div><button type="button" className="btn ghost" onClick={() => { setMessages([...messages, { text: "", when: "later", at: "" }]); setReady(null); }}>Add another message</button></div>}

          {cls === "marketing" && reply && <p className="notice small">{REPLY_HINT[reply]}</p>}
          <label className="check small"><input type="checkbox" checked={consent} onChange={(e) => { setConsent(e.target.checked); setReady(null); }} {...invalidOn("consent")} /> These people agreed to get texts from us.</label>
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
            <div className="kv"><span>{ready.ids.length > 1 ? `Total for ${ready.ids.length} messages` : "Total"}</span><b className="num">{credits(ready.totalUcr)} credits{money(ready.totalUcr, creditValue) && <small className="muted"> ≈ {money(ready.totalUcr, creditValue)}</small>}</b></div>
            {(ready.optedOut > 0 || ready.invalid > 0) && <p className="small muted">{n(ready.optedOut)} opted out and {n(ready.invalid)} not valid were left out.</p>}
            {anyLater && <p className="small muted">Scheduled messages are charged when they go, at that day’s price.</p>}
            <p className="small muted">{DND_NOTE}</p>
            {plan?.note && <p className="notice small">{plan.note}</p>}
            {over && <p className="notice alert small" role="alert">{ready.totalUcr > ready.balanceUcr ? (canTopUp ? "That’s more than your business has. Top up in Billing first." : "That’s more than your business has. Ask the owner to top up.") : "That’s more than your allowance has left. Remove some numbers, or ask the owner for more."}</p>}
            <div><button type="button" className="btn lime" onClick={send} disabled={!!busy || !!over || !plan?.canSend}>{busy?.startsWith("Sending") ? busy : anyLater ? (messages.every((m) => m.when === "later") ? "Schedule" : "Send and schedule") : `Send to ${n(plan?.going ?? 0)} ${plan?.going === 1 ? "number" : "numbers"}`}</button></div>
          </> : est.lines.length ? <>
            <div className="tbl-wrap" role="region" aria-label="Estimated cost per network" tabIndex={0}><table className="tbl"><thead><tr><th>Network</th><th className="r">Numbers</th><th className="r">Estimated cost</th></tr></thead><tbody>
              {est.lines.map((l) => <tr key={l.network}><td>{l.network === "abroad" ? "Other countries" : network(l.network)}</td><td className="r num">{n(l.numbers)}</td><td className="r num">{l.costUcr === null ? "Priced at the check" : credits(l.costUcr)}</td></tr>)}
            </tbody></table></div>
            <div className="kv"><span>{messages.length > 1 ? `Estimate for ${messages.length} messages` : "Estimate"}</span><b className="num">{credits(est.totalUcr)} credits{money(est.totalUcr, creditValue) && <small className="muted"> ≈ {money(est.totalUcr, creditValue)}</small>}</b></div>
            <p className="small muted">{messages.some((m) => !m.text) ? "Counted as one part per message until you write it. " : ""}{DND_NOTE}</p>
            <p className="small muted">Check the cost to see the exact figures and send.</p>
          </> : <div className="empty"><b className="h2">Add numbers to see the cost</b><span className="small">The count and cost per network show here as you type or choose numbers. {DND_NOTE}</span></div>}
          <hr className="rule" />
          <SlidePuzzle />
        </div>
      </section>
    </div>
  );
}
