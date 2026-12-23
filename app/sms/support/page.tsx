/**
 * Page `/sms/support`. Permission checked on the server: `sms.send` (via smsPage). Which conversations a person sees
 * is row-level security on messaging.support_tickets: their own, and every one for the owner and marketing lead.
 *
 * Support (BetaSMS spec phase 4b, migration 0100): "chat with support" and complaints. The list, newest activity
 * first, and one primary action: open a conversation. Loading and error states come from the SMS layout.
 */

import type { Metadata } from "next";
import Link from "next/link";
import { TOPIC_WORDS, listCampaigns, myTickets } from "@/products/messaging/messaging";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { NewTicket } from "./NewTicket";

export const metadata: Metadata = { title: "Support" };

const when = (d: Date) => new Date(d).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const STATUS: Record<string, [string, string]> = { open: ["Waiting for us", "warn"], answered: ["We answered", "ok"], closed: ["Closed", ""] };

export default async function SmsSupport() {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const tickets = await myTickets(g.actor);
  // The campaigns the person can see, newest first, so a complaint can name one.
  const campaigns = (await listCampaigns(g.actor)).slice(0, 50).map((c) => ({ id: c.id, name: c.name }));
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS</span><h1 className="display d-m">Support</h1>
        <p className="lede">Ask us about delivery, credits, sender names or your account, or make a complaint. We answer here and tell you under Notices.</p></div>
        <div className="ph-r"><NewTicket campaigns={campaigns} /></div></div>
      {tickets.length ? <section className="panel" aria-label="Conversations"><div className="list">
        {tickets.map((x) => { const s = STATUS[x.status]; return (
          <div className="li" key={x.id}><span className="grow">
            <Link href={`/sms/support/${x.id}`} className="small"><b>{x.subject}</b></Link>
            <small>{TOPIC_WORDS[x.topic]} · {x.openedBy} · {when(x.updatedAt)}</small></span>
            <span className={"tag " + s[1]}>{s[0]}</span></div>); })}
      </div></section> : <section className="panel empty"><h2 className="h2">No conversations yet</h2>
        <span className="small">Something not delivering, a charge you don’t recognise, or a sender name stuck? Tell us and we’ll answer here.</span>
        <NewTicket campaigns={campaigns} ghost /></section>}
    </div>
  );
}
