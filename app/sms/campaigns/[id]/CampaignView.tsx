/**
 * One SMS campaign (client). A draft walks through step 2 (numbers: pasted or from a file, sent to the server in
 * pieces so a million numbers never travel in one request) and step 3 (the cost per network and the balance after,
 * the speed and start time, then Send behind a confirmation that names the count and the cost). A started campaign
 * shows how far it has gone, with pause, resume and stop (stop is confirmed, because it can't be undone).
 *
 * Every rule is checked again on the server: consent, opt-outs, the business's limits and the price. Nothing here
 * decides what is charged; the breakdown is the server's own figure.
 */
"use client";
import { PartLink as Link } from "@/components/parts/PartLink";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, type FormError } from "@/components/console/FormDialog";
import type { BreakdownLine, CampaignView as Campaign } from "@/products/messaging/messaging";
import { readNumbersFile } from "@/components/sms/numbersFile";
import { numbersInText } from "@/products/messaging/messaging/numbers";
import { addCampaignNumbers, addGroupsToCampaign, campaignBreakdown, setCampaignState, startCampaign, stopRepeats } from "../../actions";
import { campaignState, credits, creditsDown, n, network } from "../../format";

/** Numbers sent per request: well inside the server's 50,000 and the 2 MB request limit (next.config.ts). */
const PIECE = 20_000;
/** A campaign's ceiling (products/messaging/messaging CAMPAIGN_MAX_NUMBERS); checked again on the server. */
const MAX = 1_000_000;

/** Pulls phone numbers out of pasted text or a CSV (the shared rule in products/messaging/messaging/numbers.ts). */
const numbersIn = numbersInText;
/** An address book group as the draft offers it. */
type Group = { id: string; name: string; size: number };

/** Renders the campaign. */
export function CampaignView({ c, canTopUp, groups = [] }: { c: Campaign; canTopUp: boolean; groups?: Group[] }) {
  const [label, tag] = campaignState(c);
  const draft = c.status === "draft";
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow"><Link href="/sms/campaigns">Campaigns</Link> · {c.class === "transactional" ? "Transactional" : "Marketing"}</span>
        <h1 className={c.name.length > 32 ? "h1" : "display d-m"}>{c.name}</h1>
        <p className="lede">From <span className="num">{c.sender}</span> · {c.parts} {c.parts === 1 ? "part" : "parts"} per message · <span className={"tag " + tag}>{label}</span></p></div></div>
      {draft ? <Draft c={c} canTopUp={canTopUp} groups={groups} /> : <Sending c={c} canTopUp={canTopUp} />}
    </div>
  );
}

function Steps({ on }: { on: 2 | 3 }) {
  const s = (k: number, t: string) => <li className={"step" + (k < on ? " done" : k === on ? " on" : "")} aria-current={k === on ? "step" : undefined}><span className="n" aria-hidden="true">{k < on ? "✓" : k}</span><span className="lbl">{t}</span>{k < on && <span className="sr-only"> (done)</span>}</li>;
  return <ol className="steps" aria-label="Campaign steps" style={{ listStyle: "none", margin: 0, padding: 0, flexDirection: "row" }}>{s(1, "Message")}{s(2, "Numbers")}{s(3, "Check cost and send")}</ol>;
}

function Draft({ c, canTopUp, groups }: { c: Campaign; canTopUp: boolean; groups: Group[] }) {
  return (
    <>
      <Steps on={c.recipients ? 3 : 2} />
      <div className="split">
        <div className="stack s16"><Numbers c={c} />{groups.length > 0 && <FromGroups c={c} groups={groups} />}</div>
        {/* Keyed on the count, so adding numbers drops the old cost and checks again (finding S-158). */}
        <Review key={c.recipients} c={c} canTopUp={canTopUp} />
      </div>
    </>
  );
}

type Tally = { added: number; invalid: number; repeated: number; optedOut: number; total: number };

function Numbers({ c }: { c: Campaign }) {
  const { run } = useRun();
  const [text, setText] = useState("");
  const [file, setFile] = useState<{ name: string; numbers: string[] } | null>(null);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tally, setTally] = useState<Tally | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const list = file ? file.numbers : numbersIn(text);

  async function readFile(f: File | undefined) {
    setError(null);
    if (!f) return setFile(null);
    if (f.size > 40 * 1024 * 1024) { setFile(null); return setError("That file is over 40 MB. Split it, or keep only the phone number column."); }
    setBusy("Reading the file…");
    try { setFile(await readNumbersFile(f)); } catch (e) { setError((e as Error).message || "We couldn’t read that file. Save it as CSV or plain text and try again."); }
    setBusy(null);
  }

  async function add() {
    setError(null);
    if (!list.length) return setError("Paste numbers or choose a file first.");
    if (c.recipients + list.length > MAX) return setError(`A campaign can have at most ${n(MAX)} numbers. This would make ${n(c.recipients + list.length)}.`);
    if (!consent) return setError("Confirm that everyone on this list agreed to get texts from you.");
    const sum: Tally = { added: 0, invalid: 0, repeated: 0, optedOut: 0, total: c.recipients };
    const pieces = Math.ceil(list.length / PIECE);
    for (let i = 0; i < pieces; i++) {
      setBusy(pieces > 1 ? `Adding numbers: part ${i + 1} of ${pieces}…` : "Adding numbers…");
      let got: Tally | null = null;
      const err = await run(addCampaignNumbers({ campaignId: c.id, numbers: list.slice(i * PIECE, (i + 1) * PIECE), consent: true }),
        { onOk: (r) => { got = r.data as Tally; } });
      if (err || !got) {
        setBusy(null);
        // Pieces already saved stay saved (each is its own transaction), so say exactly where it stopped.
        return setError(i ? `${err ?? "That didn’t go through."} The first ${n(i * PIECE)} numbers were added; add the rest again.` : (err ?? "That didn’t go through. Try again."));
      }
      const g: Tally = got;
      sum.added += g.added; sum.invalid += g.invalid; sum.repeated += g.repeated; sum.optedOut += g.optedOut; sum.total = g.total;
    }
    setBusy(null); setTally(sum); setText(""); setFile(null); setConsent(false);
    if (fileRef.current) fileRef.current.value = "";
  }

  return (
    <section className="panel" aria-labelledby="cn-h">
      <div className="panel-h"><h2 className="h2" id="cn-h">Numbers</h2><span className="tag"><span className="num">{n(tally?.total ?? c.recipients)}</span>&nbsp;on the list</span></div>
      <div className="stack s16 pad">
        <div className="field"><label htmlFor="cn-t">Paste numbers</label>
          <textarea id="cn-t" name="numbers" className="input" rows={6} value={text} disabled={!!file || !!busy} onChange={(e) => setText(e.target.value)}
            placeholder={"08031234567\n+2348031234567"} aria-describedby="cn-th" />
          <small className="muted" id="cn-th">One per line, or separated by commas. Local numbers like 0803… are read as Nigerian.</small></div>
        <div className="field"><label htmlFor="cn-f">Or choose a file</label>
          <input id="cn-f" ref={fileRef} type="file" accept=".xlsx,.csv,.txt,text/csv,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="input" disabled={!!busy} onChange={(e) => readFile(e.target.files?.[0])} />
          <small className="muted">Excel (.xlsx), CSV or text, up to {n(MAX)} numbers. We read the phone numbers and ignore other columns.</small></div>
        {list.length > 0 && <p className="small" aria-live="polite"><b className="num">{n(list.length)}</b> numbers found{file ? <> in {file.name}</> : null}.</p>}
        <label className="check small"><input type="checkbox" name="consent" checked={consent} onChange={(e) => setConsent(e.target.checked)} disabled={!!busy} />
          Everyone on this list agreed to get texts from us.</label>
        <p className="small muted">People who opted out from any business on the platform are left out for you.</p>
        {error && <p className="notice alert small" role="alert">{error}</p>}
        <div aria-live="polite" className="small">{busy ? busy : tally && <span>{n(tally.added)} added · {n(tally.optedOut)} opted out · {n(tally.repeated)} already on the list · {n(tally.invalid)} not valid</span>}</div>
        <div><button type="button" className={c.recipients ? "btn ghost" : "btn lime"} onClick={add} disabled={!!busy}>{busy ? "Adding…" : "Add numbers"}</button></div>
      </div>
    </section>
  );
}

/** Adds saved address book groups to the draft; the server reads them, so the numbers never come to the browser. */
function FromGroups({ c, groups }: { c: Campaign; groups: Group[] }) {
  const { run } = useRun();
  const [picked, setPicked] = useState<string[]>([]);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const count = groups.filter((g) => picked.includes(g.id)).reduce((s, g) => s + g.size, 0);
  async function add() {
    setError(null);
    if (!picked.length) return setError("Choose at least one group.");
    if (!consent) return setError("Confirm that everyone in these groups agreed to get texts from you.");
    setBusy(true);
    const err = await run(addGroupsToCampaign({ campaignId: c.id, groupIds: picked, consent: true }));
    setBusy(false);
    if (err) return setError(err);
    setPicked([]); setConsent(false);
  }
  return (
    <section className="panel" aria-labelledby="cg-h">
      <div className="panel-h"><h2 className="h2" id="cg-h">From your address book</h2><Link className="small" href="/sms/contacts">Manage groups</Link></div>
      <div className="stack s16 pad">
        <fieldset className="stack s8" style={{ border: 0, padding: 0, margin: 0 }}><legend className="sr-only">Groups</legend>
          {groups.slice(0, 50).map((g) => <label key={g.id} className="check small"><input type="checkbox" checked={picked.includes(g.id)} disabled={busy}
            onChange={(e) => setPicked(e.target.checked ? [...picked, g.id].slice(0, 20) : picked.filter((x) => x !== g.id))} /> {g.name} <span className="muted num">{n(g.size)}</span></label>)}
        </fieldset>
        {picked.length > 0 && <p className="small" aria-live="polite">Up to <b className="num">{n(count)}</b> numbers; repeats across groups count once.</p>}
        <label className="check small"><input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} disabled={busy} /> Everyone in these groups agreed to get texts from us.</label>
        {error && <p className="notice alert small" role="alert">{error}</p>}
        <div><button type="button" className="btn ghost" onClick={() => void add()} disabled={busy}>{busy ? "Adding…" : "Add groups"}</button></div>
      </div>
    </section>
  );
}

type Breakdown = { lines: BreakdownLine[]; totalUcr: number; unpriced: number; balanceUcr: number };

/** How often a campaign can repeat, as people say it. */
const EVERY = { day: "Every day", week: "Every week", month: "Every month" } as const;

/** One label and value row, in the workspace's .kv row style. */
const Kv = ({ k, children }: { k: string; children: ReactNode }) => <div className="kv"><span>{k}</span><b>{children}</b></div>;

const SPEEDS = [[100, "100 a minute"], [600, "600 a minute"], [3000, "3,000 a minute"], [6000, "6,000 a minute"]] as const;

/** Where to top up: the billing page for the owner; others are told who can (finding S-163). */
function TopUp({ can }: { can: boolean }) {
  return can ? <Link href="/app/billing">Top up</Link> : <>Ask the owner to top up</>;
}

function Review({ c, canTopUp }: { c: Campaign; canTopUp: boolean }) {
  const { run } = useRun();
  const [b, setB] = useState<Breakdown | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [speed, setSpeed] = useState(600);
  const [when, setWhen] = useState<"now" | "later">("now");
  const [at, setAt] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [every, setEvery] = useState<"" | "day" | "week" | "month">("");
  const [times, setTimes] = useState(4);

  async function check() {
    setError(null); setBusy(true);
    let got: Breakdown | null = null;
    // A read: no toast for it (run() would show "Breakdown ready."), just the figures.
    try {
      const r = await campaignBreakdown({ campaignId: c.id });
      if (r.ok) got = r.data as Breakdown; else setError(r.error);
    } catch { setError("We couldn’t work out the cost just now. Try again."); }
    setBusy(false);
    if (got) setB(got);
    return got;
  }
  // The cost loads by itself once there are numbers, so the next step is always on screen (finding S-160).
  useEffect(() => {
    if (!c.recipients) return;
    const t = setTimeout(() => void check(), 0); // after paint, not inside the effect itself
    return () => clearTimeout(t);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  async function openConfirm() {
    // Check again just before Send, so the confirmation never shows an old count or cost (finding S-158).
    if (await check()) setConfirm(true);
  }
  const counted = b ? b.lines.reduce((s, l) => s + l.numbers, 0) : 0;
  // Numbers on networks without a price are skipped by the gateway, so the confirmation names only those that go.
  const going = b ? counted - b.unpriced : 0;
  const short = b ? b.totalUcr > b.balanceUcr : false;

  async function send(): Promise<FormError> {
    if (when === "later" && !at) return { error: "Choose when it starts.", field: "startAt" };
    if (every && (times < 2 || times > 52)) return { error: "Choose 2 to 52 sends in all.", field: "times" };
    const err = await run(startCampaign({ campaignId: c.id, perMinute: speed, ...(when === "later" ? { startAt: new Date(at).toISOString() } : {}),
      ...(every ? { repeat: { every, times } } : {}) }));
    if (err) return { error: err };
    setConfirm(false);
  }

  if (!c.recipients) return (
    <section className="panel empty" aria-labelledby="cr-h"><h2 className="h2" id="cr-h">Check cost and send</h2>
      <span className="small">Add numbers first. You’ll see the count and cost on each network before anything is sent.</span></section>
  );
  return (
    <section className="panel" aria-labelledby="cr-h">
      <div className="panel-h"><h2 className="h2" id="cr-h">Check cost and send</h2><button type="button" className="btn ghost sm" onClick={() => void check()} disabled={busy}>{busy ? "Checking…" : b ? "Check again" : "Check cost"}</button></div>
      <div className="stack s16 pad">
        {error && <p className="notice alert small" role="alert">{error}</p>}
        {!b ? <p className="small muted" aria-live="polite">{busy ? "Working out the cost on each network…" : "See how many numbers are on each network and what they’ll cost, before you send."}</p> : <>
          <div className="tbl-wrap" role="region" aria-label="Cost per network" tabIndex={0}><table className="tbl"><thead><tr><th>Network</th><th className="r">Numbers</th><th className="r wide-only">Per part</th><th className="r">Cost</th></tr></thead><tbody>
            {b.lines.map((l) => <tr key={l.country + l.network}><td>{network(l.network)}{l.country !== "NG" && l.country !== "XX" ? <small>{l.country}</small> : null}</td>
              <td className="r num">{n(l.numbers)}</td><td className="r num wide-only">{credits(l.priceUcr)}</td><td className="r num">{l.costUcr === null ? "Can’t send" : credits(l.costUcr)}</td></tr>)}
          </tbody><tfoot><tr><th>Total</th><th className="r num">{n(counted)}</th><th className="wide-only" /><th className="r num">{credits(b.totalUcr)}</th></tr></tfoot></table></div>
          <div aria-live="polite"><Kv k="Credits now"><span className="num">{creditsDown(b.balanceUcr)}</span></Kv><Kv k="After sending"><span className="num">{creditsDown(b.balanceUcr - b.totalUcr)}</span></Kv></div>
          {b.unpriced > 0 && <p className="notice small">{n(b.unpriced)} numbers are on networks we don’t send to yet. They’ll be skipped and not charged.</p>}
          {short && <p className="notice alert small">You need {credits(b.totalUcr - b.balanceUcr)} more credits. Sending stops when credits run out. <TopUp can={canTopUp} /> first.</p>}
          <p className="small muted">Numbers on Do-Not-Disturb are skipped for marketing and never charged, so the real cost can be lower. Each message is charged when it is accepted.</p>
          <div className="field"><label htmlFor="cr-s">Speed</label><select id="cr-s" name="perMinute" className="select" value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
            {SPEEDS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select>
            <small className="muted">Slower spreads replies and clicks out. Marketing texts go out between 8 am and 8 pm.</small></div>
          <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}><legend className="small" style={{ fontWeight: 600 }}>Start</legend>
            {/* Native radios: arrow keys and one label each come with them (finding S-165). */}
            <div className="row" style={{ gap: 16 }}>
              <label className="check small"><input type="radio" name="when" value="now" checked={when === "now"} onChange={() => setWhen("now")} />Now</label>
              <label className="check small"><input type="radio" name="when" value="later" checked={when === "later"} onChange={() => setWhen("later")} />At a set time</label></div>
            {when === "later" && <><label htmlFor="cr-at" className="small">Start at</label><input id="cr-at" name="startAt" type="datetime-local" className="input" value={at} onChange={(e) => setAt(e.target.value)} /></>}</fieldset>
          <div className="row" style={{ gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
            <div className="field"><label htmlFor="cr-r">Repeat</label><select id="cr-r" name="repeat" className="select" value={every} onChange={(e) => setEvery(e.target.value as typeof every)}>
              <option value="">Send once</option>{(Object.keys(EVERY) as (keyof typeof EVERY)[]).map((k) => <option key={k} value={k}>{EVERY[k]}</option>)}</select></div>
            {every && <div className="field"><label htmlFor="cr-x">Sends in all</label><input id="cr-x" name="times" type="number" min={2} max={52} className="input" style={{ width: 100 }} value={times} onChange={(e) => setTimes(Number(e.target.value))} /></div>}
          </div>
          {every && <p className="small muted">Each repeat goes to the same numbers with the same message, is made a day before it’s due, and is charged only when it goes. Anyone who opts out in between is left out.</p>}
          <div><button type="button" className="btn lime" onClick={() => void openConfirm()} disabled={going === 0 || busy}>{when === "now" ? "Send campaign" : "Schedule campaign"}</button></div>
        </>}
      </div>
      {confirm && b && <FormDialog eyebrow="Check cost and send · 3 of 3" title={`Send to ${n(going)} numbers?`} verb={when === "now" ? "Send now" : "Schedule"} onClose={() => setConfirm(false)} onSubmit={send}>
        <div><Kv k="From"><span className="num">{c.sender}</span></Kv><Kv k="Cost up to"><span className="num">{credits(b.totalUcr)}</span> credits</Kv>
          <Kv k="Speed">{n(speed)} a minute</Kv>{every && <Kv k="Repeats">{EVERY[every]}, {n(times)} sends in all</Kv>}<Kv k="Starts">{when === "now" ? "Now" : at ? new Date(at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "Choose a time"}</Kv></div>
        {b.unpriced > 0 && <p className="small">{n(b.unpriced)} numbers on networks we don’t send to yet are skipped.</p>}
        <p className="small">Messages are charged as they are accepted, and charges aren’t refunded. You can pause or stop it while it sends.</p>
      </FormDialog>}
    </section>
  );
}

function Sending({ c, canTopUp }: { c: Campaign; canTopUp: boolean }) {
  const { run, fire, pending } = useRun();
  const router = useRouter();
  // A sending campaign refreshes itself every 15 seconds, so progress moves without a reload (finding S-168).
  useEffect(() => {
    if (c.status !== "running") return;
    const t = setInterval(() => router.refresh(), 15_000);
    return () => clearInterval(t);
  }, [c.status, router]);
  const [stop, setStop] = useState(false);
  const share = c.recipients ? Math.min(100, Math.floor(((c.accepted + c.refused) / c.recipients) * 100)) : 0;
  const live = c.status === "running" || c.status === "paused";
  const platformPaused = c.status === "paused" && !!c.statusReason && c.statusReason !== "no_credit";
  return (
    <>
      <div className="kpis k4">
        <div className="kpi"><span className="eyebrow">Numbers</span><b>{n(c.recipients)}</b></div>
        <div className="kpi"><span className="eyebrow">Sent</span><b>{n(c.accepted)}</b><span className="delta">charged as accepted</span></div>
        <div className="kpi"><span className="eyebrow">Not sent</span><b>{n(c.refused)}</b><span className="delta">{c.optedOut ? `${n(c.optedOut)} opted out since upload · ` : ""}not charged</span></div>
        <div className="kpi"><span className="eyebrow">Speed</span><b>{n(c.perMinute)}</b><span className="delta">a minute</span></div>
      </div>
      <section className="panel" aria-labelledby="cs-h">
        <div className="panel-h"><h2 className="h2" id="cs-h">Progress</h2>
          {live && <div className="row" style={{ gap: 8 }}>
            {c.status === "running" && <button type="button" className="btn ghost sm" disabled={pending} onClick={() => fire(setCampaignState({ campaignId: c.id, action: "pause" }))}>Pause</button>}
            {c.status === "paused" && !platformPaused && <button type="button" className="btn lime sm" disabled={pending} onClick={() => fire(setCampaignState({ campaignId: c.id, action: "resume" }))}>Resume</button>}
            <button type="button" className="btn ghost sm" onClick={() => setStop(true)}>Stop</button></div>}</div>
        <div className="stack s16 pad">
          <div className="bar tall lime" role="progressbar" aria-label="Campaign progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={share}><span style={{ width: `${share}%` }} /></div>
          <p className="small"><b className="num">{share}%</b> done · {n(Math.max(0, c.recipients - c.accepted - c.refused))} still to go</p>
          {c.status === "paused" && c.statusReason === "no_credit" && <p className="notice alert small">Paused because credits ran out. <TopUp can={canTopUp} />, then resume.</p>}
          {platformPaused && <p className="notice small">We paused this campaign to check it. We’ll tell you what happens next; you can still stop it.</p>}
          {c.status === "done" && <p className="notice lime small">Every number on the list has been sent to. Delivery reports keep arriving for up to 2 days.</p>}
          {c.status === "stopped" && <p className="small muted">Stopped. Messages not yet sent were cancelled and not charged.</p>}
          {c.repeatOf && <p className="small muted">Send {c.repeatNo} of a repeating campaign. <Link href={`/sms/campaigns/${c.repeatOf}`}>See the first send</Link></p>}
          {c.repeatEvery && <div className="row" style={{ gap: 12, flexWrap: "wrap", alignItems: "center" }}>
            <p className="small" style={{ margin: 0 }}>{EVERY[c.repeatEvery]} · {n(c.repeatMade ?? 1)} of {n(c.repeatTotal ?? 0)} sends made{c.repeatNextAt ? ` · next made ${new Date(new Date(c.repeatNextAt).getTime() - 86_400_000).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}, sends ${new Date(c.repeatNextAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}` : " · no more repeats"}</p>
            {c.repeatNextAt && <button type="button" className="btn ghost sm" disabled={pending} onClick={() => fire(stopRepeats({ campaignId: c.id }))}>Stop repeats</button>}</div>}
        </div>
      </section>
      {stop && <FormDialog eyebrow="Stop campaign" title={`Stop ${c.name}?`} verb="Stop campaign" danger onClose={() => setStop(false)}
        onSubmit={async () => { const err = await run(setCampaignState({ campaignId: c.id, action: "stop" })); if (err) return { error: err }; setStop(false); }}>
        <p className="small">The {n(Math.max(0, c.recipients - c.accepted - c.refused))} messages not yet sent are cancelled. You can’t restart it; make a new campaign to send again.</p>
      </FormDialog>}
    </>
  );
}
