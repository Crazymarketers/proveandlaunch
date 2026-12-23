/**
 * Page `/console/sms/support/[id]`. Permission checked on the server: `platform.sms.manage`.
 *
 * One support conversation (BetaSMS spec phase 4b, migration 0100): the business's messages and ours (staff names
 * shown here only), and the answer box. Loading and error states come from the SMS gateway layout and the console's
 * error boundary.
 */

import type { Metadata } from "next";
import Link from "next/link";
import { requestMeta, requireActor } from "@/shared/security/request-context";
import { TOPIC_WORDS, consoleTicket } from "@/products/messaging/messaging";
import { AnswerBox } from "./AnswerBox";

export const metadata: Metadata = { title: "SMS support conversation" };

const when = (d: Date) => new Date(d).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export default async function ConsoleSmsSupportTicket({ params }: { params: Promise<{ id: string }> }) {
  const actor = await requireActor("platform.sms.manage");
  const t = await consoleTicket(actor, (await params).id, await requestMeta());
  if (!t) return (
    <section className="panel empty"><h2 className="h2">We couldn’t find that conversation</h2>
      <Link className="btn ghost" href="/console/sms/support">Back to support</Link></section>);
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow"><Link href="/console/sms/support">Support</Link> · {TOPIC_WORDS[t.topic]}</span>
        <h1 className="display d-m">{t.subject}</h1>
        <p className="lede">{t.business} · opened by {t.openedBy}{t.campaignId && <> · about campaign <span className="num">{t.campaignId.slice(0, 8)}</span></>} · {t.status === "closed" ? "closed" : t.status === "answered" ? "answered" : "waiting for us"}</p></div></div>
      <section className="panel" aria-label="Messages"><div className="list">
        {t.messages.map((m) => (
          <div className="li" key={m.id} style={m.fromUs ? { background: "#F8F7F4" } : undefined}><span className="grow">
            <small><b>{m.author}</b> · {when(m.at)}</small>
            <span className="small" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{m.body}</span></span>
            {m.fromUs && <span className="tag ok">Us</span>}</div>))}
      </div></section>
      <AnswerBox id={t.id} />
    </div>
  );
}
