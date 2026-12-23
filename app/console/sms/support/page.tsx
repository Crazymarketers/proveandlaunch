/**
 * Page `/console/sms/support`. Permission checked on the server: `platform.sms.manage`.
 *
 * Support (BetaSMS spec phase 4b, migration 0100): every business's conversations with us, waiting ones first and
 * complaints at the top of those, with a filter by status. Businesses wrote these to us on purpose, so staff read them
 * without a support session. Loading and error states come from the SMS gateway layout and the console's error boundary.
 */

import type { Metadata } from "next";
import Link from "next/link";
import { requireActor } from "@/shared/security/request-context";
import { TOPIC_WORDS, consoleTickets, smsTabCounts } from "@/products/messaging/messaging";
import { SmsTabs } from "../SmsTabs";

export const metadata: Metadata = { title: "SMS support" };

const when = (d: Date) => new Date(d).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const STATUS: Record<string, [string, string]> = { open: ["Waiting for us", "warn"], answered: ["Answered", "ok"], closed: ["Closed", ""] };
const FILTERS = [["", "All"], ["open", "Waiting for us"], ["answered", "Answered"], ["closed", "Closed"]] as const;

export default async function ConsoleSmsSupport({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  const actor = await requireActor("platform.sms.manage");
  const status = (await searchParams).status ?? "";
  const [tickets, counts] = [await consoleTickets(actor, { status }), await smsTabCounts(actor)];
  const waiting = status === "open" ? tickets.length : tickets.filter((t) => t.status === "open").length;
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">Support</h1>
        <p className="lede">Businesses’ questions and complaints. Answer here; they see “Support”, never your name, and get a notice.</p></div></div>
      <SmsTabs on="support" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests, support: waiting }} />
      <nav className="row" aria-label="Filter by status" style={{ gap: 8 }}>
        {FILTERS.map(([k, label]) => <Link key={k} href={k ? `/console/sms/support?status=${k}` : "/console/sms/support"} className={"btn sm " + (status === k ? "lime" : "ghost")} aria-current={status === k ? "page" : undefined}>{label}</Link>)}
      </nav>
      {tickets.length ? <section className="panel" aria-label="Conversations"><div className="list">
        {tickets.map((x) => { const s = STATUS[x.status]; return (
          <div className="li" key={x.id}><span className="grow">
            <Link href={`/console/sms/support/${x.id}`} className="small"><b>{x.subject}</b></Link>
            <small>{x.business} · {x.openedBy} · {TOPIC_WORDS[x.topic]} · {when(x.updatedAt)}</small></span>
            {x.topic === "complaint" && <span className="tag alert">Complaint</span>}<span className={"tag " + s[1]}>{s[0]}</span></div>); })}
      </div></section> : <section className="panel empty"><h2 className="h2">Nothing here</h2>
        <span className="small">{status ? "No conversations with this status." : "No business has written to support yet."}</span>
        {status && <Link className="btn ghost" href="/console/sms/support">Show all</Link>}</section>}
    </div>
  );
}
