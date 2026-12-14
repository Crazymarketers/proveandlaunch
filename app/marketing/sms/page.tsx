/**
 * Page `/marketing/sms`. Permission checked on the server: `sms.send` (via smsPage; others see the permission-denied state).
 *
 * Design mk-01 (SMS overview): credits left, the last day's sending, recent campaigns, and what needs the person
 * (no approved sender name yet, drafts waiting, a campaign paused for credits). Only the business's own figures.
 */

import type { Metadata } from "next";
import Link from "next/link";
import { listCampaigns, mySenderIds, smsOverview } from "@/modules/messaging";
import { SmsTabs } from "./SmsTabs";
import { NoSms } from "./NoSms";
import { smsPage } from "./guard";
import { campaignState, credits, n, pct } from "./format";

export const metadata: Metadata = { title: "SMS" };

export default async function Sms() {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const [o, campaigns, senders] = [await smsOverview(g.actor), await listCampaigns(g.actor), await mySenderIds(g.actor)];
  const approved = senders.filter((s) => s.status === "approved");
  const outOfCredit = campaigns.filter((c) => c.status === "paused" && c.statusReason === "no_credit");
  const needs: { title: string; line: string; href: string; verb: string }[] = [
    ...(!approved.length ? [{ title: "Get a sender name approved", line: "Every text goes out under a name you registered. It usually takes a day.", href: "/marketing/sms/senders", verb: "Request a name" }] : []),
    ...outOfCredit.map((c) => ({ title: `${c.name} stopped: out of credits`, line: g.canTopUp ? "Top up, then resume it from the campaign." : "Ask the owner to top up, then resume it from the campaign.", href: `/marketing/sms/campaigns/${c.id}`, verb: "Open campaign" })),
    ...(o.campaigns.drafts ? [{ title: `${o.campaigns.drafts} draft ${o.campaigns.drafts === 1 ? "campaign" : "campaigns"}`, line: "Add numbers, check the cost and send.", href: "/marketing/sms/campaigns", verb: "See drafts" }] : []),
  ];
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">Marketing · SMS</span><h1 className="display d-m">SMS</h1>
        <p className="lede">Send campaigns to people who agreed to hear from you, and see what was delivered.</p></div>
        <div className="ph-r">{approved.length > 0 ? <Link className="btn lime" href="/marketing/sms/campaigns?new=1">New campaign</Link>
          : g.manage && <Link className="btn lime" href="/marketing/sms/senders">Request a sender name</Link>}</div></div>
      <SmsTabs on="overview" manage={g.manage} />
      <div className="kpis k4">
        <div className="kpi"><span className="eyebrow">Credits left</span><b>{credits(o.balanceUcr)}</b><span className="delta">{g.canTopUp ? <Link href="/app/billing">Top up</Link> : "Ask the owner to top up"}</span></div>
        <div className="kpi"><span className="eyebrow">Sent (24h)</span><b>{n(o.last24h.accepted)}</b><span className="delta">{n(o.last24h.waiting)} on the way</span></div>
        <div className="kpi"><span className="eyebrow">Delivered (24h)</span><b>{pct(o.last24h.delivered, o.last24h.accepted)}</b><span className="delta">{n(o.last24h.failed)} not delivered</span></div>
        <div className="kpi"><span className="eyebrow">Campaigns</span><b>{o.campaigns.running}</b><span className="delta">sending · {o.campaigns.scheduled} scheduled</span></div>
      </div>
      <div className="split">
        <section className="panel" aria-labelledby="mk-c"><div className="panel-h"><h2 className="h2" id="mk-c">Campaigns</h2><Link className="btn ghost sm" href="/marketing/sms/campaigns">All campaigns</Link></div>
          {campaigns.length ? <div className="list">{campaigns.slice(0, 5).map((c) => {
            const [label, tag] = campaignState(c);
            return <Link className="li" key={c.id} href={`/marketing/sms/campaigns/${c.id}`}><span className="grow"><b className="small">{c.name}</b>
              <small><span className="num">{c.sender}</span> · {c.parts} {c.parts === 1 ? "part" : "parts"} · {n(c.recipients)} numbers</small></span><span className={"tag " + tag}>{label}</span></Link>;
          })}</div> : <div className="empty"><b className="h2">No campaigns yet</b><span className="small">{approved.length ? "Write a message, add your numbers, check the cost and send." : "First get a sender name approved."}</span>
            {approved.length > 0 && <Link className="btn ghost" href="/marketing/sms/campaigns?new=1">New campaign</Link>}</div>}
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
