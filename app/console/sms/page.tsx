/**
 * Page `/console/sms`. Permission checked on the server: `platform.sms.manage`.
 *
 * Design sa-01 (SMS gateway overview): what is moving now, what is stuck, which partners are up, and delivery per
 * network over the last day. Counts only: the console never shows a business's numbers or texts here.
 */

import type { Metadata } from "next";
import Link from "next/link";
import { requireActor } from "@/shared/security/request-context";
import { gatewayOverview, listPartners, smsTabCounts } from "@/products/messaging/messaging";
import { SmsTabs } from "./SmsTabs";
import { ago, n, network, pct } from "./format";

export const metadata: Metadata = { title: "SMS gateway" };

export default async function SmsGateway() {
  const actor = await requireActor("platform.sms.manage");
  const [o, partners, counts] = [await gatewayOverview(actor), await listPartners(actor), await smsTabCounts(actor)];
  const sent = o.networks.reduce((a, x) => a + x.sent, 0);
  const delivered = o.networks.reduce((a, x) => a + x.delivered, 0);
  const live = partners.filter((p) => p.status !== "paused");
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">SMS gateway</h1>
        <p className="lede">Live traffic across every business. Partner names show here only; businesses never see them.</p></div>
        <div className="ph-r"><Link className="btn ghost" href="/console/audit?q=sms.">Open audit log</Link><Link className="btn lime" href="/console/sms/partners?add=1">Add partner</Link></div></div>
      <SmsTabs on="overview" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests }} />
      <div className="kpis k5">
        <div className="kpi"><span className="eyebrow">Accepted (last hour)</span><b>{n(o.acceptedLastHour)}</b><span className="delta">{o.runningCampaigns} {o.runningCampaigns === 1 ? "campaign" : "campaigns"} sending</span></div>
        <div className="kpi"><span className="eyebrow">Delivered (24h)</span><b>{pct(delivered, sent)}</b><span className="delta">of {n(sent)} sent</span></div>
        <div className="kpi"><span className="eyebrow">Waiting to go</span><b>{n(o.waiting)}</b><span className="delta">{o.oldestWaiting ? `oldest due ${ago(o.oldestWaiting)}` : "nothing overdue"}</span></div>
        <div className="kpi"><span className="eyebrow">Held for review</span><b>{n(o.held)}</b><span className={"delta" + (o.held ? " down" : "")}>{o.held ? "a content or sender rule stopped them" : "none"}</span></div>
        <div className="kpi"><span className="eyebrow">Sender IDs to check</span><b>{n(o.senderRequests)}</b><span className="delta">{o.senderRequests ? <Link href="/console/sms/senders">Review requests</Link> : "all decided"}</span></div>
      </div>
      <div className="split">
        <section className="panel" aria-labelledby="sms-net"><div className="panel-h"><h2 className="h2" id="sms-net">Delivery by network (24h)</h2></div>
          {o.networks.length ? (
            <div className="tbl-wrap" role="region" aria-labelledby="sms-net" tabIndex={0}><table className="tbl"><thead><tr><th>Network</th><th className="r">Sent</th><th className="r">Delivered</th><th className="r">Failed</th><th className="r">Receipt time</th><th>Status</th></tr></thead><tbody>
              {o.networks.map((x) => {
                const rate = x.sent ? x.delivered / x.sent : 1;
                return <tr key={x.network}><td className="nm">{network(x.network)}</td><td className="r num">{n(x.sent)}</td><td className="r num">{pct(x.delivered, x.sent)}</td><td className="r num">{n(x.failed)}</td>
                  <td className="r num">{x.reportDelayS === null ? "—" : `${x.reportDelayS}s`}</td>
                  <td>{rate < 0.8 ? <span className="tag alert">Delivering poorly</span> : (x.reportDelayS ?? 0) > 15 ? <span className="tag alert">Slow receipts</span> : <span className="tag ok">Healthy</span>}</td></tr>;
              })}
            </tbody></table></div>
          ) : <div className="empty"><b className="h2">No traffic in the last day</b><span className="small">Figures appear here about an hour after messages start going out.</span></div>}
        </section>
        <section className="panel" aria-labelledby="sms-pt"><div className="panel-h"><h2 className="h2" id="sms-pt">Partners</h2><Link className="btn ghost sm" href="/console/sms/partners">See all</Link></div>
          {live.length ? <div className="list">{live.slice(0, 8).map((p) => (
            <div className="li" key={p.id}><span className="grow"><b className="small">{p.name}</b><small>{p.bindsUp ?? 0} of {p.binds} connections up · {p.status === "demoted" ? "moved to the back of its routes" : `${n(p.sent24)} sent today`}</small></span>
              {p.downSince ? <span className="st warn">Down {ago(p.downSince)}</span> : !p.hasPassword ? <span className="st warn">No password</span> : (p.bindsUp ?? 0) === 0 ? <span className="st warn">Not connected</span> : <span className="st ok">Connected</span>}</div>))}
            <div className="li"><span className="grow small muted">{o.partners.bindsUp} of {o.partners.binds} connections up across {o.partners.active + o.partners.demoted} partners · {o.partners.paused} paused</span></div>
          </div> : <div className="empty"><b className="h2">No partners sending yet</b><span className="small">Add the first partner, set its password and turn it on to start sending.</span><Link className="btn ghost" href="/console/sms/partners?add=1">Add partner</Link></div>}
        </section>
      </div>
    </>
  );
}
