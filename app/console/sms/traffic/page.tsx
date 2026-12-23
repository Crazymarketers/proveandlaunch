/**
 * Page `/console/sms/traffic`. Permission checked on the server: `platform.sms.manage`.
 *
 * Traffic across every business (owner, 20 Dec 2026): the same delivery and network graphs the businesses get, plus
 * how messages came in (web, HTTP, SMPP), the busiest businesses and a page of messages with every step's time and
 * the partner that carried each one, for tracing a delivery problem. The number is masked and the text never shown:
 * both come from definer functions (migration 0091) that leave the support gate around business content shut.
 */

import type { Metadata } from "next";
import Link from "next/link";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { listTenants } from "@/platform/identity/directory";
import { DOOR_WORDS, listPartners, platformReport, SMS_STATUSES, smsTabCounts, STATUS_WORDS, type PlatformRow } from "@/products/messaging/messaging";
import { DailyBars, DeliveryShare, GROUP_OF, NetworkShare } from "@/components/sms/ReportCharts";
import { SmsTabs } from "../SmsTabs";
import { n, network, pct } from "../format";

export const metadata: Metadata = { title: "SMS traffic" };

const KEYS = ["from", "to", "tenant", "partner", "status", "network", "door", "q"] as const;
const time = (d: Date | null) => (d ? new Date(d).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—");

export default async function SmsTraffic({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const actor = await requireActor("platform.sms.manage");
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === "string" && sp[k] ? (sp[k] as string) : undefined);
  const filters = Object.fromEntries([...KEYS, "after"].map((k) => [k, one(k)]).filter(([, v]) => v)) as Record<string, string>;
  const [r, partners, counts] = [await platformReport(actor, filters), await listPartners(actor), await smsTabCounts(actor)];
  const businesses = (await withPlatform({ userId: actor.userId }, (q) => listTenants(q))).filter((t) => t.products.sms).map((t) => ({ id: t.id, name: t.name }));
  const partnerName = new Map(partners.map((p) => [p.id, p.name]));
  const total = r.totals.messages;
  const grp = (k: "delivered" | "waiting" | "undelivered") => r.byStatus.filter((s) => GROUP_OF[s.status] === k).reduce((a, s) => a + s.messages, 0);
  const qs = (extra: Record<string, string | undefined>) => {
    const u = new URLSearchParams();
    for (const k of KEYS) { const v = k in extra ? extra[k] : filters[k]; if (v) u.set(k, v); }
    for (const [k, v] of Object.entries(extra)) if (!(KEYS as readonly string[]).includes(k) && v) u.set(k, v);
    return u.toString();
  };
  const filtered = KEYS.some((k) => k !== "from" && k !== "to" && filters[k]);
  const doors = [...r.byDoor].sort((a, b) => b.messages - a.messages);
  const door = (k: string) => DOOR_WORDS[k as keyof typeof DOOR_WORDS] ?? k;
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">Traffic</h1>
        <p className="lede">Every business’s messages and what happened to them. Numbers are masked and texts are never shown here.</p></div>
        <div className="ph-r"><Link className="btn ghost" href="/console/sms/queues">Open queues</Link></div></div>
      <SmsTabs on="traffic" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests }} />

      <form className="panel" method="get" action="/console/sms/traffic" aria-label="Filter the traffic" style={{ padding: 16 }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 150px), 1fr))", gap: 12, alignItems: "end" }}>
          <div className="field"><label htmlFor="tf-from">From</label><input id="tf-from" name="from" type="date" className="input" defaultValue={r.from} /></div>
          <div className="field"><label htmlFor="tf-to">To</label><input id="tf-to" name="to" type="date" className="input" defaultValue={r.to} /></div>
          <div className="field"><label htmlFor="tf-b">Business</label><select id="tf-b" name="tenant" className="select" defaultValue={filters.tenant ?? ""}>
            <option value="">Every business</option>{businesses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></div>
          <div className="field"><label htmlFor="tf-p">Partner</label><select id="tf-p" name="partner" className="select" defaultValue={filters.partner ?? ""}>
            <option value="">Any partner</option>{partners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div>
          <div className="field"><label htmlFor="tf-st">Status</label><select id="tf-st" name="status" className="select" defaultValue={filters.status ?? ""}>
            <option value="">All statuses</option>{SMS_STATUSES.map((s) => <option key={s} value={s}>{STATUS_WORDS[s]}</option>)}</select></div>
          <div className="field"><label htmlFor="tf-nw">Network</label><select id="tf-nw" name="network" className="select" defaultValue={filters.network ?? ""}>
            <option value="">All networks</option>{[...new Set([...r.byNetwork.map((x) => x.network), ...(filters.network ? [filters.network] : [])])].map((k) => <option key={k} value={k}>{network(k)}</option>)}</select></div>
          <div className="field"><label htmlFor="tf-dr">Came in by</label><select id="tf-dr" name="door" className="select" defaultValue={filters.door ?? ""}>
            <option value="">Any way</option>{(["web", "http", "smpp"] as const).map((d) => <option key={d} value={d}>{DOOR_WORDS[d]}</option>)}</select></div>
          <div className="field"><label htmlFor="tf-q">Message id</label><input id="tf-q" name="q" className="input num" maxLength={16} defaultValue={filters.q ?? ""} inputMode="search" /></div>
          <div style={{ display: "flex", gap: 8 }}><button type="submit" className="btn">Show traffic</button>
            {filtered && <Link className="btn ghost" href={`/console/sms/traffic?${qs({ tenant: undefined, partner: undefined, status: undefined, network: undefined, door: undefined, q: undefined })}`}>Clear filters</Link>}</div>
        </div>
        <small className="muted" style={{ display: "block", marginTop: 8 }}>Up to 31 days at a time. The partner and message id filters apply to the message list; the figures above it cover the whole period.</small>
      </form>

      <div className="kpis k5">
        <div className="kpi"><span className="eyebrow">Messages</span><b>{n(total)}</b><span className="delta">{n(r.totals.parts)} parts</span></div>
        <div className="kpi"><span className="eyebrow">Delivered</span><b>{pct(grp("delivered"), total)}</b><span className="delta">{n(grp("delivered"))} messages</span></div>
        <div className="kpi"><span className="eyebrow">Not delivered</span><b>{pct(grp("undelivered"), total)}</b><span className={"delta" + (grp("undelivered") ? " down" : "")}>{n(grp("undelivered"))} undelivered, expired or rejected</span></div>
        <div className="kpi"><span className="eyebrow">On the way</span><b>{n(grp("waiting"))}</b><span className="delta">queued or submitted</span></div>
        <div className="kpi"><span className="eyebrow">Came in by</span><b>{doors.length ? door(doors[0].door) : "—"}</b>
          <span className="delta">{doors.map((d) => `${door(d.door)} ${pct(d.messages, total)}`).join(" · ") || "no messages"}</span></div>
      </div>

      <div className="split">
        <DeliveryShare byStatus={r.byStatus} id="tr-del" />
        <NetworkShare byNetwork={r.byNetwork} id="tr-net" name={network} />
      </div>
      <div className="split">
        <DailyBars byDay={r.byDay} id="tr-day" />
        <section className="panel" aria-labelledby="tr-biz"><div className="panel-h"><h2 className="h2" id="tr-biz">Busiest businesses</h2><span className="small muted">top 20</span></div>
          {r.byBusiness.length ? <div className="tbl-wrap" role="region" aria-labelledby="tr-biz" tabIndex={0}><table className="tbl"><thead><tr><th>Business</th><th className="r">Messages</th><th className="r">Delivered</th></tr></thead><tbody>
            {r.byBusiness.map((b) => <tr key={b.tenantId}><td className="nm"><Link href={`/console/sms/traffic?${qs({ tenant: b.tenantId })}`}>{b.name}</Link></td>
              <td className="r num">{n(b.messages)}</td><td className="r num">{pct(b.delivered, b.messages)}</td></tr>)}
          </tbody></table></div> : <div className="empty"><b className="h2">No traffic in this period</b><span className="small">Pick other dates or clear a filter.</span></div>}
        </section>
      </div>

      <section className="panel" aria-labelledby="tr-msg">
        <div className="panel-h"><h2 className="h2" id="tr-msg">Messages</h2><span className="small muted">newest first · {r.from} to {r.to}</span></div>
        {r.rows.length ? <>
          <div className="tbl-wrap wide-only" role="region" aria-labelledby="tr-msg" tabIndex={0}><table className="tbl"><thead><tr>
            <th>Business</th><th>To</th><th>Came in by</th><th>Partner</th><th>Collected</th><th>Submitted</th><th>Report</th><th>Status</th></tr></thead><tbody>
            {r.rows.map((m) => <Row key={m.id} m={m} partner={m.partnerId ? partnerName.get(m.partnerId) ?? "Removed partner" : null} />)}
          </tbody></table></div>
          <div className="narrow-only list" aria-label="Messages">{r.rows.map((m) => (
            <div className="li" key={m.id} style={{ display: "block" }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}><b className="small">{m.business}</b><span className={"tag " + tag(m.status)}>{STATUS_WORDS[m.status]}</span></div>
              <small className="muted"><span className="num">{m.toMasked}</span> · {network(m.network)} · {DOOR_WORDS[m.door]} · {m.partnerId ? partnerName.get(m.partnerId) ?? "Removed partner" : "No partner yet"}</small>
              <small className="muted num" style={{ display: "block" }}>Collected {time(m.collectedAt)} · submitted {time(m.submittedAt)} · report {time(m.reportAt)}</small>
              {m.errorMeaning && m.status !== "delivered" && <small className="muted" style={{ display: "block" }}>{m.errorMeaning}</small>}
            </div>))}</div>
          {r.next && <div className="li"><span className="grow small muted">Showing the newest {r.rows.length}.</span><Link className="btn ghost sm" href={`/console/sms/traffic?${qs({ after: r.next })}`}>Show older messages</Link></div>}
        </> : <div className="empty"><b className="h2">{filtered ? "No messages match these filters" : "No messages in this period"}</b>
          <span className="small">{filtered ? "Clear a filter or pick other dates." : "Messages from every business show here as they arrive."}</span>
          {filtered && <Link className="btn ghost" href="/console/sms/traffic">Clear filters</Link>}</div>}
      </section>
    </>
  );
}

function tag(s: PlatformRow["status"]) { return GROUP_OF[s] === "delivered" ? "ok" : GROUP_OF[s] === "undelivered" ? "alert" : ""; }

/** One message: who sent it, the masked number, how it came in, which partner carried it and every step's time. */
function Row({ m, partner }: { m: PlatformRow; partner: string | null }) {
  return (
    <tr>
      <td className="small">{m.business}<small className="muted">from {m.sender}</small></td>
      <td><span className="num">{m.toMasked}</span><small className="muted">{network(m.network)} · <span className="num">{m.ref}</span></small></td>
      <td className="small">{DOOR_WORDS[m.door]}</td>
      <td className="small">{partner ?? "—"}{m.attempts && m.attempts > 1 ? <small className="muted">{m.attempts} tries</small> : null}{m.partnerRef && <small className="muted num">{m.partnerRef}</small>}</td>
      <td className="small num">{time(m.collectedAt)}</td><td className="small num">{time(m.submittedAt)}</td><td className="small num">{time(m.reportAt)}</td>
      <td><span className={"tag " + tag(m.status)}>{STATUS_WORDS[m.status]}</span>{m.errorMeaning && m.status !== "delivered" && <small className="muted" style={{ display: "block", maxWidth: 220 }}>{m.errorMeaning}</small>}</td>
    </tr>
  );
}
