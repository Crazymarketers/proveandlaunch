/**
 * Page `/sms/reports`. Permission checked on the server: `sms.send` (via smsPage; others see the permission-denied state).
 *
 * The detailed delivery report the owner asked for on 20 Dec 2026: for each message when it was sent, how it was sent
 * (web campaign, HTTP API or SMPP), when we collected it, when it was submitted to the network and when the network's
 * report came back, with every status (submitted, delivered, undelivered, expired, rejected...) and why in plain
 * words; a delivery graph and a network graph; messages per day; and a download.
 *
 * Who sees what is decided on the server by row-level security (migration 0091): the owner every message, a
 * department lead their department's, everyone else their own campaigns. The filters only narrow that. They live in
 * the address (a plain GET form), so a report can be bookmarked, shared inside the business and used by keyboard.
 */

import type { Metadata } from "next";
import { PartLink as Link } from "@/components/parts/PartLink";
import { mySchedules, smsReport, STATUS_WORDS, DOOR_WORDS, SMS_STATUSES, REPORT_EXPORT_MAX, REPORT_MAX_PARTS, type ReportRow } from "@/products/messaging/messaging";
import { DeliveryShare, NetworkShare, DailyBars, GROUP_OF } from "@/components/sms/ReportCharts";
import { NoSms } from "../NoSms";
import { SchedulesPanel } from "./SchedulesPanel";
import { smsPage } from "../guard";
import { DEPARTMENT_WORDS, SPACES, isDepartmentLead, type SmsDepartment } from "../departments";
import { credits, n, network, pct } from "../format";

export const metadata: Metadata = { title: "SMS reports" };

const KEYS = ["from", "to", "status", "network", "door", "department", "person", "campaign", "q"] as const;
const time = (d: Date | null) => (d ? new Date(d).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "—");

export default async function SmsReports({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === "string" && sp[k] ? (sp[k] as string) : undefined);
  const filters = Object.fromEntries([...KEYS, "after"].map((k) => [k, one(k)]).filter(([, v]) => v)) as Record<string, string>;
  const [r, schedules] = [await smsReport(g.actor, filters), await mySchedules(g.actor)];
  const owner = g.actor.role === "owner";
  const lead = isDepartmentLead(g.actor.role);
  const total = r.totals.messages;
  const grp = (k: "delivered" | "waiting" | "undelivered") => r.byStatus.filter((s) => GROUP_OF[s.status] === k).reduce((a, s) => a + s.messages, 0);
  const qs = (extra: Record<string, string | undefined>) => {
    const u = new URLSearchParams();
    for (const k of KEYS) { const v = k in extra ? extra[k] : filters[k]; if (v) u.set(k, v); }
    for (const [k, v] of Object.entries(extra)) if (!(KEYS as readonly string[]).includes(k) && v) u.set(k, v);
    return u.toString();
  };
  const filtered = KEYS.some((k) => k !== "from" && k !== "to" && filters[k]);
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">{SPACES[g.department].name}</span><h1 className="display d-m">Reports</h1>
        <p className="lede">{owner ? "Every message your business sent, from every department, and what happened to it." : lead ? `Every message your department sent, and what happened to it.` : "Every message you sent, and what happened to it."}</p></div>
        {/* Excel, CSV or a PDF summary (BetaSMS spec phase 4b); over 50,000 messages, in pieces of 50,000. */}
        <div className="ph-r row" style={{ gap: 8, flexWrap: "wrap" }}><a className="btn lime" href={`/sms/reports/export?${qs({ format: "xlsx" })}`} download>Download Excel</a>
          <a className="btn ghost" href={`/sms/reports/export?${qs({ format: "csv" })}`} download>CSV</a>
          <a className="btn ghost" href={`/sms/reports/export?${qs({ format: "pdf" })}`} download>PDF summary</a></div></div>
      {total > REPORT_EXPORT_MAX && <p className="notice small">This report has {total.toLocaleString("en-GB")} messages, so downloads come in pieces of {REPORT_EXPORT_MAX.toLocaleString("en-GB")}:{" "}
        {Array.from({ length: Math.min(REPORT_MAX_PARTS, Math.ceil(total / REPORT_EXPORT_MAX)) }, (_, i) => <span key={i}>{i ? ", " : ""}<a href={`/sms/reports/export?${qs({ format: "xlsx", part: String(i + 1) })}`} download>part {i + 1}</a></span>)}.
        {Math.ceil(total / REPORT_EXPORT_MAX) > REPORT_MAX_PARTS ? " Narrow the dates to get the rest." : ""}</p>}

      <form className="panel" method="get" action="/sms/reports" aria-label="Filter the report" style={{ padding: 16 }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 150px), 1fr))", gap: 12, alignItems: "end" }}>
          <div className="field"><label htmlFor="rf-from">From</label><input id="rf-from" name="from" type="date" className="input" defaultValue={r.from} /></div>
          <div className="field"><label htmlFor="rf-to">To</label><input id="rf-to" name="to" type="date" className="input" defaultValue={r.to} /></div>
          <div className="field"><label htmlFor="rf-st">Status</label><select id="rf-st" name="status" className="select" defaultValue={filters.status ?? ""}>
            <option value="">All statuses</option>{SMS_STATUSES.map((s) => <option key={s} value={s}>{STATUS_WORDS[s]}</option>)}</select></div>
          <div className="field"><label htmlFor="rf-nw">Network</label><select id="rf-nw" name="network" className="select" defaultValue={filters.network ?? ""}>
            <option value="">All networks</option>{[...new Set([...r.byNetwork.map((x) => x.network), ...(filters.network ? [filters.network] : [])])].map((k) => <option key={k} value={k}>{network(k)}</option>)}</select></div>
          {(owner || g.manage) && <div className="field"><label htmlFor="rf-dr">How it was sent</label><select id="rf-dr" name="door" className="select" defaultValue={filters.door ?? ""}>
            <option value="">Any way</option>{(["web", "http", "smpp"] as const).map((d) => <option key={d} value={d}>{DOOR_WORDS[d]}</option>)}</select></div>}
          {owner && <div className="field"><label htmlFor="rf-dp">Department</label><select id="rf-dp" name="department" className="select" defaultValue={filters.department ?? ""}>
            <option value="">All departments</option>{(Object.keys(DEPARTMENT_WORDS) as SmsDepartment[]).map((d) => <option key={d} value={d}>{DEPARTMENT_WORDS[d]}</option>)}</select></div>}
          {(owner || lead) && r.people.length > 0 && <div className="field"><label htmlFor="rf-pp">Sent by</label><select id="rf-pp" name="person" className="select" defaultValue={filters.person ?? ""}>
            <option value="">Anyone</option>{r.people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div>}
          {r.campaigns.length > 0 && <div className="field"><label htmlFor="rf-cp">Campaign</label><select id="rf-cp" name="campaign" className="select" defaultValue={filters.campaign ?? ""}>
            <option value="">All campaigns</option>{r.campaigns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>}
          <div className="field"><label htmlFor="rf-q">Number or message id</label><input id="rf-q" name="q" className="input" maxLength={20} defaultValue={filters.q ?? ""} inputMode="search" /></div>
          <div style={{ display: "flex", gap: 8 }}><button type="submit" className="btn">Show report</button>
            {filtered && <Link className="btn ghost" href={`/sms/reports?${qs({ status: undefined, network: undefined, door: undefined, department: undefined, person: undefined, campaign: undefined, q: undefined })}`}>Clear filters</Link>}</div>
        </div>
        <small className="muted" style={{ display: "block", marginTop: 8 }}>Up to 31 days at a time. Times are in your browser’s time zone; the download uses UTC.</small>
      </form>

      <div className="kpis k5">
        <div className="kpi"><span className="eyebrow">Messages</span><b>{n(total)}</b><span className="delta">{n(r.totals.parts)} parts</span></div>
        <div className="kpi"><span className="eyebrow">Delivered</span><b>{pct(grp("delivered"), total)}</b><span className="delta">{n(grp("delivered"))} messages</span></div>
        <div className="kpi"><span className="eyebrow">Not delivered</span><b>{pct(grp("undelivered"), total)}</b><span className={"delta" + (grp("undelivered") ? " down" : "")}>{n(grp("undelivered"))} undelivered, expired or rejected</span></div>
        <div className="kpi"><span className="eyebrow">On the way</span><b>{n(grp("waiting"))}</b><span className="delta">queued or submitted</span></div>
        <div className="kpi"><span className="eyebrow">Cost</span><b>{credits(r.totals.costUcr)}</b><span className="delta">credits</span></div>
      </div>

      <div className="split">
        <DeliveryShare byStatus={r.byStatus} id="rp-del" />
        <NetworkShare byNetwork={r.byNetwork} id="rp-net" name={network} />
      </div>
      <DailyBars byDay={r.byDay} id="rp-day" />

      <section className="panel" aria-labelledby="rp-msg">
        <div className="panel-h"><h2 className="h2" id="rp-msg">Messages</h2><span className="small muted">newest first · {r.from} to {r.to}</span></div>
        {r.rows.length ? <>
          <div className="tbl-wrap wide-only" role="region" aria-labelledby="rp-msg" tabIndex={0}><table className="tbl"><thead><tr>
            <th>To</th><th>Network</th><th>How it was sent</th><th>Sent</th><th>Collected</th><th>Submitted</th><th>Report</th><th>Status</th><th className="r">Cost</th></tr></thead><tbody>
            {r.rows.map((m) => <Row key={m.id} m={m} />)}
          </tbody></table></div>
          <div className="narrow-only list" aria-label="Messages">{r.rows.map((m) => <Card key={m.id} m={m} />)}</div>
          {r.next && <div className="li"><span className="grow small muted">Showing the newest {r.rows.length}.</span><Link className="btn ghost sm" href={`/sms/reports?${qs({ after: r.next })}`}>Show older messages</Link></div>}
        </> : <div className="empty"><b className="h2">{filtered ? "No messages match these filters" : "No messages in this period"}</b>
          <span className="small">{filtered ? "Clear a filter or pick other dates." : "Messages you send show here with every step of their delivery."}</span>
          {filtered ? <Link className="btn ghost" href="/sms/reports">Clear filters</Link> : <Link className="btn ghost" href="/sms/send">Send SMS</Link>}</div>}
      </section>
      {/* Reports by email at close of work, or weekly or monthly (BetaSMS spec phase 4b, 0100): a link, never the figures. */}
      <SchedulesPanel schedules={schedules} />
    </div>
  );
}

function tag(s: ReportRow["status"]) { return GROUP_OF[s] === "delivered" ? "ok" : GROUP_OF[s] === "undelivered" ? "alert" : ""; }
function how(m: ReportRow) { return m.door === "web" ? (m.campaign ?? "Campaign") : DOOR_WORDS[m.door]; }

/** One message on a wide screen: every time in its own column, and why it wasn't delivered under its status. */
function Row({ m }: { m: ReportRow }) {
  return (
    <tr>
      <td><span className="num">{m.to}</span><small className="num muted">{m.ref}</small></td>
      <td className="small">{network(m.network)}</td>
      <td className="small">{how(m)}<small className="muted">{m.door === "web" ? `Web · ${m.sentBy ?? "someone"}${m.department ? ` · ${DEPARTMENT_WORDS[m.department as SmsDepartment] ?? m.department}` : ""}` : `from ${m.sender}`}</small></td>
      <td className="small num">{time(m.sentAt)}</td><td className="small num">{time(m.collectedAt)}</td>
      <td className="small num">{time(m.submittedAt)}</td><td className="small num">{time(m.reportAt)}</td>
      <td><span className={"tag " + tag(m.status)}>{STATUS_WORDS[m.status]}</span>{m.errorMeaning && m.status !== "delivered" && <small className="muted" style={{ display: "block", maxWidth: 220 }}>{m.errorMeaning}</small>}</td>
      <td className="r small num">{credits(m.costUcr)}<small className="muted">{m.parts} {m.parts === 1 ? "part" : "parts"}</small></td>
    </tr>
  );
}

/** The same message on a phone: the status first, then the steps as a short timeline. */
function Card({ m }: { m: ReportRow }) {
  return (
    <div className="li" style={{ display: "block" }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}><b className="small num">{m.to}</b><span className={"tag " + tag(m.status)}>{STATUS_WORDS[m.status]}</span></div>
      <small className="muted">{network(m.network)} · {how(m)}{m.sentBy ? ` · ${m.sentBy}` : ""}</small>
      <dl className="small" style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "2px 12px", margin: "8px 0 0" }}>
        <dt className="muted">Sent</dt><dd className="num" style={{ margin: 0 }}>{time(m.sentAt)}</dd>
        <dt className="muted">Collected</dt><dd className="num" style={{ margin: 0 }}>{time(m.collectedAt)}</dd>
        <dt className="muted">Submitted</dt><dd className="num" style={{ margin: 0 }}>{time(m.submittedAt)}</dd>
        <dt className="muted">Report</dt><dd className="num" style={{ margin: 0 }}>{time(m.reportAt)}</dd>
      </dl>
      {m.errorMeaning && m.status !== "delivered" && <small className="muted" style={{ display: "block", marginTop: 4 }}>{m.errorMeaning}</small>}
    </div>
  );
}
