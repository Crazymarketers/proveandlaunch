/**
 * Page `/sms/voice/[id]`. Permission checked on the server: `sms.send` (via smsPage); row-level security on
 * messaging.voice_campaigns decides whether the person may see this send (their own, or any for the owner and
 * marketing lead), so another person's id shows "not found".
 *
 * One voice send (BetaSMS spec phase 5a): for a draft, the cost per calling code and the balance, with Start as the
 * primary action; once started, how the calls went and who answered; when finished, "send again" to the numbers that
 * didn't answer. Loading and error states come from the SMS layout.
 */

import type { Metadata } from "next";
import Link from "next/link";
import { getVoiceSend, voiceSendCost } from "@/products/messaging/messaging";
import { NoSms } from "../../NoSms";
import { smsPage } from "../../guard";
import { CALL_WORDS, VOICE_STATE } from "../words";
import { SendActions } from "./SendActions";

export const metadata: Metadata = { title: "Voice send" };

const n = (x: number) => x.toLocaleString("en-GB");
const when = (d: Date | null) => (d ? new Date(d).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");

export default async function VoiceSendPage({ params }: { params: Promise<{ id: string }> }) {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const { id } = await params;
  const s = await getVoiceSend(g.actor, id);
  if (!s) return (<section className="panel empty"><h1 className="h2">We couldn’t find that voice send</h1>
    <span className="small">It may belong to someone else in your team. Open your list again.</span><Link className="btn ghost" href="/sms/voice">Open voice sends</Link></section>);
  const cost = s.status === "draft" ? await voiceSendCost(g.actor, id) : null;
  const [w, tone] = VOICE_STATE[s.status];
  const c = s.counts;
  const placed = c.answered + c.no_answer + c.busy + c.failed;
  const again = c.no_answer + c.busy + c.failed;
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><Link href="/sms/voice" className="small">← Voice sends</Link><span className="eyebrow">Voice SMS · <span className={"tag " + tone}>{w}</span></span>
        <h1 className="display d-m">{s.name}</h1><p className="lede">{s.clipName} to {n(s.recipients)} number{s.recipients === 1 ? "" : "s"}.{s.startedAt ? ` Started ${when(s.startedAt)}.` : ""}</p></div>
        <div className="ph-r"><SendActions id={s.id} status={s.status} again={again} cost={cost && { total: cost.totalCredits, balance: cost.balance, unpriced: cost.unpriced }} /></div></div>

      {cost && <section className="panel" aria-labelledby="co-h"><div className="panel-h"><h2 className="h2" id="co-h">Cost before you start</h2></div>
        <div className="tbl-wrap" role="region" aria-labelledby="co-h" tabIndex={0}><table className="tbl"><thead><tr><th>Numbers in</th><th className="r">Numbers</th><th className="r">Credits each</th><th className="r">Credits</th></tr></thead><tbody>
          {cost.lines.map((l) => <tr key={l.label}><td>{l.label}</td><td className="r num">{n(l.numbers)}</td><td className="r num">{n(l.creditsPerCall)}</td><td className="r num">{n(l.numbers * l.creditsPerCall)}</td></tr>)}
          {cost.unpriced > 0 && <tr><td>No price yet (can’t be called)</td><td className="r num">{n(cost.unpriced)}</td><td className="r">—</td><td className="r">—</td></tr>}
        </tbody></table></div>
        <p className="small pad">{cost.blocks} block{cost.blocks === 1 ? "" : "s"} of 30 seconds per call. Total <b className="num">{n(cost.totalCredits)}</b> credits; your balance is <b className="num">{n(cost.balance)}</b>.
          {cost.unpriced > 0 ? " Some numbers have no voice price yet, so this send can’t start. Ask us under Support." : cost.totalCredits > cost.balance ? " Top up in Wallet first." : " Every call is charged when you start, answered or not."}</p>
      </section>}

      {s.status !== "draft" && <div className="kpis k4">
        <div className="kpi"><span className="eyebrow">Answered</span><b>{n(c.answered)}</b><span className="delta">{placed ? `${((c.answered / placed) * 100).toFixed(1)}% of calls made` : "no calls yet"}</span></div>
        <div className="kpi"><span className="eyebrow">No answer or busy</span><b>{n(c.no_answer + c.busy)}</b><span className="delta">can be sent again</span></div>
        <div className="kpi"><span className="eyebrow">Couldn’t connect</span><b>{n(c.failed)}</b><span className="delta">number off or unreachable</span></div>
        <div className="kpi"><span className="eyebrow">Still to call</span><b>{n(c.waiting + c.calling)}</b><span className="delta">{c.opted_out ? `${n(c.opted_out)} opted out, not called` : "08:00 to 20:00"}</span></div>
      </div>}

      <section className="panel" aria-labelledby="ca-h"><div className="panel-h"><h2 className="h2" id="ca-h">Calls</h2></div>
        {s.calls.length ? <div className="tbl-wrap" role="region" aria-labelledby="ca-h" tabIndex={0}><table className="tbl"><thead><tr><th>Number</th><th>How it went</th><th className="r">Listened</th><th>Ended</th></tr></thead><tbody>
          {s.calls.map((x) => <tr key={x.id}><td className="num">+{x.to}</td><td>{CALL_WORDS[x.status] ?? x.status}</td><td className="r num">{x.seconds === null ? "—" : `${x.seconds}s`}</td><td className="small">{when(x.endedAt)}</td></tr>)}
        </tbody></table></div> : <p className="small muted pad">No numbers in this send.</p>}
        {s.recipients > s.calls.length && <p className="small muted pad">Showing the first {n(s.calls.length)} of {n(s.recipients)}, unanswered first.</p>}
      </section>
    </div>
  );
}
