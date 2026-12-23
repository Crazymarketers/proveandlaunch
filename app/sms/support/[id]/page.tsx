/**
 * Page `/sms/support/[id]`. Permission checked on the server: `sms.send` (via smsPage); the conversation is read under
 * row-level security, so someone who can't see it (another member's, another business's) gets the not-found state.
 *
 * One support conversation (BetaSMS spec phase 4b, migration 0100): the messages in order, our side shown as
 * "Support", a box to write back, and Close when it's sorted. Loading and error states come from the SMS layout.
 */

import type { Metadata } from "next";
import Link from "next/link";
import { TOPIC_WORDS, getTicket } from "@/products/messaging/messaging";
import { NoSms } from "../../NoSms";
import { smsPage } from "../../guard";
import { ReplyBox } from "./ReplyBox";

export const metadata: Metadata = { title: "Support conversation" };

const when = (d: Date) => new Date(d).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export default async function SmsSupportTicket({ params }: { params: Promise<{ id: string }> }) {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const t = await getTicket(g.actor, (await params).id);
  if (!t) return (
    <section className="panel empty"><h2 className="h2">We couldn’t find that conversation</h2>
      <span className="small">It may belong to someone else in your team. Owners and marketing leads see every conversation.</span>
      <Link className="btn ghost" href="/sms/support">Back to support</Link></section>);
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow"><Link href="/sms/support">Support</Link> · {TOPIC_WORDS[t.topic]}</span>
        <h1 className="display d-m">{t.subject}</h1>
        <p className="lede">Opened by {t.openedBy}{t.campaignId && <> about <Link href={`/sms/campaigns/${t.campaignId}`}>a campaign</Link></>}. {t.status === "closed" ? "This conversation is closed." : t.status === "answered" ? "We answered. Write back if you need more." : "We’ll answer here."}</p></div></div>
      <section className="panel" aria-label="Messages"><div className="list">
        {t.messages.map((m) => (
          <div className="li" key={m.id} style={m.fromUs ? { background: "#F8F7F4" } : undefined}><span className="grow">
            <small><b>{m.author}</b> · {when(m.at)}</small>
            <span className="small" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{m.body}</span></span>
            {m.fromUs && <span className="tag ok">Support</span>}</div>))}
      </div></section>
      {t.status !== "closed" && <ReplyBox id={t.id} />}
    </div>
  );
}
