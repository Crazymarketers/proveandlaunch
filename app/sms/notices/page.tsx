/**
 * Page `/sms/notices`. Permission checked on the server: `sms.send` (via smsPage). Which notices a person sees is
 * row-level security on messaging.notices (the owner's money notices never reach a member).
 *
 * Notices (BetaSMS spec phase 4a, migration 0099): what happened to the business's SMS, newest first, 30 a page
 * (`?before=` pages back): a sender name decided, a campaign finished or paused by us, a top-up paid, an ID check
 * decided, a low balance, a big campaign. Kept 90 days. Loading and error states come from the SMS layout.
 */

import type { Metadata } from "next";
import Link from "next/link";
import { myNotices } from "@/products/messaging/messaging";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { MarkRead } from "./MarkRead";

export const metadata: Metadata = { title: "Notices" };

const when = (d: Date) => new Date(d).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
// Money and problems stand out; the rest is news.
const TAG: Record<string, [string, string] | undefined> = {
  low_balance: ["Balance", "alert"], big_campaign: ["Spending", "warn"], campaign_paused: ["Paused", "warn"], campaign_stopped: ["Stopped", "alert"],
  topup_paid: ["Paid", "ok"], kyc_decided: ["ID check", ""], sender_decided: ["Sender ID", ""], campaign_done: ["Finished", "ok"], support_reply: ["Support", ""],
};

export default async function SmsNotices({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const before = (await searchParams).before;
  const { notices, next } = await myNotices(g.actor, { before: typeof before === "string" ? before : undefined });
  const unread = notices.some((x) => !x.read);
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS</span><h1 className="display d-m">Notices</h1>
        <p className="lede">What happened to your texts and your account. Notices are kept for 90 days.</p></div>
        <div className="ph-r">{unread && <MarkRead />}</div></div>
      {notices.length ? <section className="panel" aria-label="Notices"><div className="list">
        {notices.map((x) => { const t = TAG[x.kind]; return (
          <div className="li" key={x.id}><span className="grow">
            <span className="small">{!x.read && <b className="tag lime" style={{ marginRight: 6 }}>New</b>}{x.text}</span>
            <small>{when(x.createdAt)}{x.link && <> · <Link href={x.link}>Open</Link></>}</small></span>
            {t && <span className={"tag " + t[1]}>{t[0]}</span>}</div>); })}
      </div>
        {next && <div style={{ padding: 16 }}><Link className="btn ghost sm" href={`/sms/notices?before=${next}`}>Show older notices</Link></div>}
      </section> : <section className="panel empty"><h2 className="h2">{before ? "No older notices" : "Nothing new"}</h2>
        <span className="small">We’ll tell you here when a sender name is decided, a campaign finishes, a payment lands or your balance runs low.</span>
        {before ? <Link className="btn ghost" href="/sms/notices">Back to newest</Link> : <Link className="btn ghost" href="/sms/campaigns">See campaigns</Link>}</section>}
    </div>
  );
}
