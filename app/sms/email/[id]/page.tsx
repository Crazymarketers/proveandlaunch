/**
 * Page `/sms/email/[id]`. Permission checked on the server: `sms.send` (via smsPage); row-level security on
 * messaging.newsletters decides whether the person may see it (their own, or any for the owner and marketing lead),
 * so another person's id shows "not found".
 *
 * One newsletter (BetaSMS spec phase 5b): a preview, for a draft the cost and the balance with Start as the primary
 * action; once started, sent, opened, clicked and unsubscribed with rates, and the addresses. "Use again" copies it.
 * The preview is our own escaped rendering in a sandboxed frame, so nothing in it can run. Loading and error states
 * come from the SMS layout.
 */

import type { Metadata } from "next";
import Link from "next/link";
import { getNewsletter, newsletterCost } from "@/products/messaging/messaging";
import { NoSms } from "../../NoSms";
import { smsPage } from "../../guard";
import { EMAIL_WORDS, NEWSLETTER_STATE, rate } from "../words";
import { NewsletterActions } from "./NewsletterActions";

export const metadata: Metadata = { title: "Newsletter" };

const n = (x: number) => x.toLocaleString("en-GB");
const when = (d: Date | null) => (d ? new Date(d).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");

export default async function NewsletterPage({ params }: { params: Promise<{ id: string }> }) {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const { id } = await params;
  const x = await getNewsletter(g.actor, id);
  if (!x) return (<section className="panel empty"><h1 className="h2">We couldn’t find that newsletter</h1>
    <span className="small">It may belong to someone else in your team. Open your list again.</span><Link className="btn ghost" href="/sms/email">Open newsletters</Link></section>);
  const cost = x.status === "draft" ? await newsletterCost(g.actor, id) : null;
  const [w, tone] = NEWSLETTER_STATE[x.status];
  const c = x.counts;
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><Link href="/sms/email" className="small">← Newsletters</Link><span className="eyebrow">Email newsletter · <span className={"tag " + tone}>{w}</span></span>
        <h1 className="display d-m">{x.name}</h1><p className="lede">“{x.subject}” from {x.fromEmail} to {n(x.recipients)} address{x.recipients === 1 ? "" : "es"}.{x.startedAt ? ` Started ${when(x.startedAt)}.` : ""}</p></div>
        <div className="ph-r"><NewsletterActions id={x.id} status={x.status} cost={cost && { total: cost.totalCredits, balance: cost.balance, priced: cost.priceUcr !== null }} /></div></div>

      {cost && <section className="panel" aria-labelledby="co-h"><div className="panel-h"><h2 className="h2" id="co-h">Cost before you start</h2></div>
        <p className="small pad">{cost.priceUcr === null ? "Email prices aren’t set yet, so this newsletter can’t start. Ask us under Support."
          : <>{n(cost.addresses)} emails at {(cost.priceUcr / 1_000_000).toLocaleString("en-GB", { maximumFractionDigits: 4 })} credits each: <b className="num">{n(cost.totalCredits)}</b> credits. Your balance is <b className="num">{n(cost.balance)}</b>.{cost.totalCredits > cost.balance ? " Top up in Wallet first." : " Every email is charged when you start."}</>}</p>
      </section>}

      {x.status !== "draft" && <div className="kpis k4">
        <div className="kpi"><span className="eyebrow">Sent</span><b>{n(c.sent)}</b><span className="delta">{c.waiting + c.sending ? `${n(c.waiting + c.sending)} still to send` : c.failed ? `${n(c.failed)} couldn’t send` : "all sent"}</span></div>
        <div className="kpi"><span className="eyebrow">Opened</span><b>{rate(c.opened, c.sent)}</b><span className="delta">{n(c.opened)} people</span></div>
        <div className="kpi"><span className="eyebrow">Clicked</span><b>{rate(c.clicked, c.sent)}</b><span className="delta">{n(c.clicked)} people</span></div>
        <div className="kpi"><span className="eyebrow">Unsubscribed</span><b>{n(c.unsubscribed)}</b><span className="delta">{c.opted_out ? `${n(c.opted_out)} left out before sending` : "never emailed again"}</span></div>
      </div>}

      <section className="panel" aria-labelledby="pv-h"><div className="panel-h"><h2 className="h2" id="pv-h">Preview</h2></div>
        <iframe title={`Preview of ${x.name}`} srcDoc={x.previewHtml} sandbox="" style={{ width: "100%", height: 480, border: 0, background: "#f4f4ef" }} />
      </section>

      <section className="panel" aria-labelledby="ad-h"><div className="panel-h"><h2 className="h2" id="ad-h">Addresses</h2></div>
        {x.rows.length ? <div className="tbl-wrap" role="region" aria-labelledby="ad-h" tabIndex={0}><table className="tbl"><thead><tr><th>Address</th><th>Status</th><th>Opened</th><th>Clicked</th></tr></thead><tbody>
          {x.rows.map((r) => <tr key={r.id}><td className="num">{r.email}</td><td>{r.unsubscribed ? "Unsubscribed" : EMAIL_WORDS[r.status] ?? r.status}</td><td>{r.opened ? "Yes" : "—"}</td><td>{r.clicked ? "Yes" : "—"}</td></tr>)}
        </tbody></table></div> : <p className="small muted pad">No addresses in this newsletter.</p>}
        {x.recipients > x.rows.length && <p className="small muted pad">Showing the first {n(x.rows.length)} of {n(x.recipients)}.</p>}
      </section>
    </div>
  );
}
