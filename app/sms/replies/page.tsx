/**
 * Page `/sms/replies`. Permission checked on the server: `sms.send` (via smsPage; a reply answers what the
 * business sent).
 *
 * Design mk-09 (inbox and opt-outs): replies to the business's short codes and numbers, newest first, 50 a page
 * (`?before=` pages back). A STOP is shown as an opt-out: the platform has already put that person on the shared
 * opt-out list, so nobody has to do it by hand. The owner and marketing leads (`sms.manage`, checked again on the
 * server) also see and change the automatic answers to HELP and STOP (migration 0109).
 */

import type { Metadata } from "next";
import Link from "next/link";
import { AUTO_REPLY_DEFAULTS, autoReplies, listReplies } from "@/products/messaging/messaging";
import { can } from "@/platform/identity/permissions";
import { AutoRepliesPanel } from "./AutoRepliesPanel";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";

export const metadata: Metadata = { title: "SMS inbox" };

const when = (d: Date) => new Date(d).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export default async function SmsReplies({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const before = (await searchParams).before;
  const [replies, answers] = await Promise.all([listReplies(g.actor, { before: typeof before === "string" ? before : undefined }),
    can(g.actor, "sms.manage", { tenantId: g.actor.tenantId }) ? autoReplies(g.actor) : null]);
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS</span><h1 className="display d-m">Inbox</h1>
        <p className="lede">Texts people sent back. Anyone who replies STOP is opted out within minutes, for every business on the platform.</p></div></div>
      {replies.length ? <section className="panel" aria-label="Replies"><div className="list">
        {replies.map((r) => (
          <div className="li" key={r.id}><span className="grow"><b className="num small">+{r.from}</b>
            <span className="small">{r.text ?? <i className="muted">Text no longer kept (over 90 days)</i>}</span>
            <small>To <span className="num">{r.to}</span>{r.campaign ? <> · answers {r.campaign}</> : r.replyTo ? <> · answers message <span className="num">{r.replyTo.slice(0, 8)}</span></> : null} · {when(r.receivedAt)}</small></span>
            {r.keyword === "stop" ? <span className="tag alert">Opted out</span> : r.keyword === "help" ? <span className="tag">Asked for help</span> : r.keyword === "start" ? <span className="tag">Said START</span> : null}</div>))}
      </div>
        {replies.length === 50 && <div style={{ padding: 16 }}><Link className="btn ghost sm" href={`/sms/replies?before=${replies[replies.length - 1].id}`}>Show older replies</Link></div>}
      </section> : <section className="panel empty"><h2 className="h2">{before ? "No older replies" : "No replies yet"}</h2>
        <span className="small">People can text back only to a short code or a phone number, not to a sender name. Ask us for a reply number through support if you want answers.</span>
        {before ? <Link className="btn ghost" href="/sms/replies">Back to newest</Link> : <Link className="btn ghost" href="/sms/campaigns">See campaigns</Link>}</section>}
      {answers && !before && <AutoRepliesPanel a={answers} defaults={AUTO_REPLY_DEFAULTS} />}
    </div>
  );
}
