/**
 * Page `/sms`. Permission checked on the server: `sms.send` (via smsPage; others see the permission-denied state).
 *
 * Design mk-01 (SMS overview): credits left, the last day's sending, recent campaigns, and what needs the person
 * (no approved sender name yet, drafts waiting, a campaign paused for credits). Only the business's own figures.
 * Since 20 Dec 2026 each department has its own space: the heading and lede are the department's, staff see their
 * allowance instead of the business balance, and the figures are only what row-level security lets them see.
 */

import type { Metadata } from "next";
import Link from "next/link";
import { listCampaigns, myAllowance, myCreditValue, mySenderIds, smsOverview } from "@/modules/messaging";
import { SPACES } from "./departments";
import { NoSms } from "./NoSms";
import { smsPage } from "./guard";
import { campaignState, credits, money, n, pct } from "./format";

export const metadata: Metadata = { title: "SMS" };

export default async function Sms() {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const [o, campaigns, senders, a, cv] = [await smsOverview(g.actor), await listCampaigns(g.actor), await mySenderIds(g.actor), await myAllowance(g.actor), await myCreditValue(g.actor)];
  // The balance in money too (BetaSMS spec: "units presented in naira and units"), once the credit value is published.
  const worth = money(o.balanceUcr, cv);
  const space = SPACES[g.department];
  const approved = senders.filter((s) => s.status === "approved");
  const outOfCredit = campaigns.filter((c) => c.status === "paused" && c.statusReason === "no_credit");
  const needs: { title: string; line: string; href: string; verb: string }[] = [
    ...(a.kind === "none" ? [{ title: "Ask for an SMS allowance", line: "The owner decides how much SMS each person can send.", href: "/sms/reports", verb: "See reports" }] : []),
    ...(!approved.length ? [{ title: "Get a sender name approved", line: "Every text goes out under a name you registered. It usually takes a day.", href: "/sms/senders", verb: "Request a name" }] : []),
    ...outOfCredit.map((c) => ({ title: `${c.name} stopped: out of credits`, line: g.canTopUp ? "Top up, then resume it from the campaign." : "Ask the owner to top up, then resume it from the campaign.", href: `/sms/campaigns/${c.id}`, verb: "Open campaign" })),
    ...(o.campaigns.drafts ? [{ title: `${o.campaigns.drafts} draft ${o.campaigns.drafts === 1 ? "campaign" : "campaigns"}`, line: "Add numbers, check the cost and send.", href: "/sms/campaigns", verb: "See drafts" }] : []),
  ];
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS</span><h1 className="display d-m">{space.name}</h1>
        <p className="lede">{space.lede}</p></div>
        <div className="ph-r">{approved.length > 0 ? <><Link className="btn ghost" href="/sms/reports">Open reports</Link><Link className="btn lime" href="/sms/send">Send SMS</Link></>
          : g.manage && <Link className="btn lime" href="/sms/senders">Request a sender name</Link>}</div></div>
      <div className="kpis k4">
        {a.kind === "owner" ? <div className="kpi"><span className="eyebrow">Credits left</span><b>{credits(o.balanceUcr)}</b><span className="delta">{worth ? <>worth {worth} · </> : null}{g.canTopUp ? <Link href="/app/billing">Top up</Link> : "Ask the owner to top up"}</span></div>
          : <div className="kpi"><span className="eyebrow">Your SMS allowance</span><b>{a.leftUcr === null ? "No limit" : credits(a.leftUcr)}</b>
            <span className="delta">{a.kind === "none" ? "ask the owner for one" : a.kind === "monthly" ? "left this month" : a.kind === "total" ? "left" : `business has ${credits(o.balanceUcr)}`}</span></div>}
        <div className="kpi"><span className="eyebrow">Sent (24h)</span><b>{n(o.last24h.accepted)}</b><span className="delta">{n(o.last24h.waiting)} on the way</span></div>
        <div className="kpi"><span className="eyebrow">Delivered (24h)</span><b>{pct(o.last24h.delivered, o.last24h.accepted)}</b><span className="delta">{n(o.last24h.failed)} not delivered</span></div>
        <div className="kpi"><span className="eyebrow">Campaigns</span><b>{o.campaigns.running}</b><span className="delta">sending · {o.campaigns.scheduled} scheduled</span></div>
      </div>
      <div className="split">
        <section className="panel" aria-labelledby="mk-c"><div className="panel-h"><h2 className="h2" id="mk-c">Campaigns</h2><Link className="btn ghost sm" href="/sms/campaigns">All campaigns</Link></div>
          {campaigns.length ? <div className="list">{campaigns.slice(0, 5).map((c) => {
            const [label, tag] = campaignState(c);
            return <Link className="li" key={c.id} href={`/sms/campaigns/${c.id}`}><span className="grow"><b className="small">{c.name}</b>
              <small><span className="num">{c.sender}</span> · {c.parts} {c.parts === 1 ? "part" : "parts"} · {n(c.recipients)} numbers</small></span><span className={"tag " + tag}>{label}</span></Link>;
          })}</div> : <div className="empty"><b className="h2">No campaigns yet</b><span className="small">{approved.length ? "Write a message, add your numbers, check the cost and send." : "First get a sender name approved."}</span>
            {approved.length > 0 && <Link className="btn ghost" href="/sms/campaigns?new=1">New campaign</Link>}</div>}
        </section>
        <section className="panel" aria-labelledby="mk-n"><div className="panel-h"><h2 className="h2" id="mk-n">Needs you</h2></div>
          {needs.length ? <div className="list">{needs.map((x) => (
            <div className="li" key={x.title}><span className="grow"><b className="small">{x.title}</b><small>{x.line}</small></span><Link className="btn ghost sm" href={x.href}>{x.verb}</Link></div>))}</div>
            : <div className="empty"><b className="h2">Nothing waiting</b><span className="small">Campaigns that need you show here.</span></div>}
          <div className="li"><span className="grow small muted">{o.transactional ? "Transactional messages are on for your business." : "Transactional messages are off. Ask us to turn them on, with your company documents."}</span></div>
        </section>
      </div>
    </div>
  );
}
