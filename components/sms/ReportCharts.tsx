/**
 * The SMS report's graphs (owner, 20 Dec 2026: "a graph that shows network percentage, a graph that shows delivery
 * percentage"), shared by every department's Reports page and the console's Traffic tab. Server-rendered HTML and
 * SVG, no chart library (shared rules 9: no new client library).
 *
 * Colour follows the design's three inks only: delivered in lime, waiting in grey, not delivered in ink. Colour is
 * never the only signal: every bar carries its name, count and percent in text, the delivery graph has a legend, and
 * the full list of statuses under it is the table view. Each mark has a title, so hovering (or a screen reader) gives
 * the exact figures.
 */

import { STATUS_WORDS, type SmsStatus } from "@/products/messaging/messaging/reports";

/** The three groups a status falls into for the graphs. */
export const GROUP_OF: Record<SmsStatus, "delivered" | "waiting" | "undelivered"> = {
  delivered: "delivered", held: "waiting", scheduled: "waiting", queued: "waiting", submitting: "waiting", submitted: "waiting",
  failed: "undelivered", expired: "undelivered", rejected: "undelivered", unknown: "undelivered", cancelled: "undelivered",
};
const FILL = { delivered: "var(--lime)", waiting: "var(--line2)", undelivered: "var(--ink)" } as const;
const GROUP_WORDS = { delivered: "Delivered", waiting: "On the way", undelivered: "Not delivered" } as const;
const pct = (part: number, whole: number) => (whole ? (part / whole) * 100 : 0);
const pctText = (part: number, whole: number) => (whole ? `${pct(part, whole).toFixed(1)}%` : "—");
const num = (v: number) => v.toLocaleString("en-GB");

/** Delivery percentage: one bar split into delivered, on the way and not delivered, then every status with its share. */
export function DeliveryShare({ byStatus, id }: { byStatus: { status: SmsStatus; messages: number }[]; id: string }) {
  const total = byStatus.reduce((a, s) => a + s.messages, 0);
  const groups = (["delivered", "waiting", "undelivered"] as const).map((g) => ({ g, n: byStatus.filter((s) => GROUP_OF[s.status] === g).reduce((a, s) => a + s.messages, 0) }));
  return (
    <section className="panel" aria-labelledby={id}>
      <div className="panel-h"><h2 className="h2" id={id}>Delivery</h2><span className="small muted">{num(total)} messages</span></div>
      {total ? <>
        <div style={{ padding: "4px 20px 0" }}>
          <b className="display d-s" style={{ display: "block" }}>{pctText(groups[0].n, total)}</b>
          <span className="small muted">delivered</span>
          {/* The 2px gaps keep neighbouring segments apart without a border colour. */}
          <div role="img" aria-label={groups.map((x) => `${GROUP_WORDS[x.g]} ${pctText(x.n, total)}`).join(", ")}
            style={{ display: "flex", gap: 2, height: 14, margin: "12px 0 8px" }}>
            {groups.filter((x) => x.n).map((x) => <span key={x.g} title={`${GROUP_WORDS[x.g]}: ${num(x.n)} (${pctText(x.n, total)})`}
              style={{ flex: `${x.n} 0 0`, minWidth: 4, background: FILL[x.g], borderRadius: 2 }} />)}
          </div>
          <ul className="small" style={{ display: "flex", flexWrap: "wrap", gap: "4px 16px", listStyle: "none", margin: 0, padding: 0 }} aria-label="Legend">
            {groups.map((x) => <li key={x.g} style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span aria-hidden="true" style={{ width: 10, height: 10, borderRadius: 2, background: FILL[x.g], outline: "1px solid var(--line2)" }} />
              {GROUP_WORDS[x.g]} <span className="num">{pctText(x.n, total)}</span></li>)}
          </ul>
        </div>
        <div className="tbl-wrap" role="region" aria-label="Every delivery status" tabIndex={0} style={{ marginTop: 12 }}>
          <table className="tbl"><thead><tr><th>Status</th><th className="r">Messages</th><th className="r">Share</th></tr></thead><tbody>
            {byStatus.map((s) => <tr key={s.status}><td>{STATUS_WORDS[s.status]}</td><td className="r num">{num(s.messages)}</td><td className="r num">{pctText(s.messages, total)}</td></tr>)}
          </tbody></table>
        </div>
      </> : <div className="empty"><b className="h2">Nothing sent in this period</b><span className="small">Pick other dates, or send a message to see how it does.</span></div>}
    </section>
  );
}

/** Network percentage: each network's share of messages, longest first, with how much of it was delivered. */
export function NetworkShare({ byNetwork, id, name }: { byNetwork: { network: string; messages: number; delivered: number }[]; id: string; name: (k: string) => string }) {
  const total = byNetwork.reduce((a, s) => a + s.messages, 0);
  return (
    <section className="panel" aria-labelledby={id}>
      <div className="panel-h"><h2 className="h2" id={id}>Networks</h2><span className="small muted">share of messages</span></div>
      {total ? <ul style={{ listStyle: "none", margin: 0, padding: "4px 20px 16px", display: "grid", gap: 14 }}>
        {byNetwork.map((x) => (
          <li key={x.network} title={`${name(x.network)}: ${num(x.messages)} messages, ${pctText(x.delivered, x.messages)} delivered`}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 12 }} className="small">
              <b>{name(x.network)}</b><span><span className="num">{pctText(x.messages, total)}</span> <span className="muted">· {num(x.messages)}</span></span></div>
            <div className="bar tall" style={{ marginTop: 6 }} role="img" aria-label={`${name(x.network)} ${pctText(x.messages, total)} of messages`}>
              <span style={{ width: `${pct(x.messages, total)}%`, borderRadius: 2 }} /></div>
            <small className="muted">{pctText(x.delivered, x.messages)} delivered</small>
          </li>))}
      </ul> : <div className="empty"><b className="h2">No networks yet</b><span className="small">Each network’s share shows once messages go out.</span></div>}
    </section>
  );
}

/** Messages per day, stacked delivered / on the way / not delivered. Shown only when the period has two days or more. */
export function DailyBars({ byDay, id }: { byDay: { day: string; delivered: number; undelivered: number; pending: number }[]; id: string }) {
  if (byDay.length < 2) return null;
  const max = Math.max(...byDay.map((d) => d.delivered + d.undelivered + d.pending), 1);
  const H = 120, W = Math.max(byDay.length * 28, 280), bw = Math.min(18, W / byDay.length - 6);
  return (
    <section className="panel" aria-labelledby={id}>
      <div className="panel-h"><h2 className="h2" id={id}>Messages per day</h2></div>
      <div style={{ padding: "4px 20px 16px", overflowX: "auto" }}>
        <svg viewBox={`0 0 ${W} ${H + 18}`} width="100%" height={H + 18} role="img" aria-label="Messages per day, delivered, on the way and not delivered" preserveAspectRatio="none" style={{ minWidth: 280 }}>
          <line x1={0} x2={W} y1={H} y2={H} stroke="var(--line2)" strokeWidth={1} />
          {byDay.map((d, i) => {
            const x = i * (W / byDay.length) + (W / byDay.length - bw) / 2;
            let y = H;
            const seg = (n: number, fill: string, key: string) => {
              if (!n) return null;
              const h = Math.max((n / max) * (H - 4), 2);
              y -= h;
              return <rect key={key} x={x} y={y} width={bw} height={Math.max(h - 2, 1)} rx={2} fill={fill} />;
            };
            return <g key={d.day}><title>{`${d.day}: ${num(d.delivered)} delivered, ${num(d.pending)} on the way, ${num(d.undelivered)} not delivered`}</title>
              {seg(d.delivered, FILL.delivered, "d")}{seg(d.pending, FILL.waiting, "p")}{seg(d.undelivered, FILL.undelivered, "u")}
              {(byDay.length <= 10 || i % Math.ceil(byDay.length / 8) === 0) && <text x={x + bw / 2} y={H + 13} fontSize={9} textAnchor="middle" fill="var(--muted)" fontFamily="var(--mono)">{d.day.slice(5)}</text>}</g>;
          })}
        </svg>
      </div>
    </section>
  );
}
