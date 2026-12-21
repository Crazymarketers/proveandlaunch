/**
 * Page `/sms/send`. Permission checked on the server: `sms.send` (via smsPage; others see the permission-denied state).
 *
 * The quick way to send (owner, 20 Dec 2026: "the staff should be able to send SMS"): one screen for a message to up
 * to 1,000 numbers, for every department. Under the hood it is a campaign like any other (same sender, consent,
 * opt-out, price and allowance checks on the server), so it shows in Campaigns and Reports. Bigger lists, files and
 * scheduling stay on Campaigns.
 */

import type { Metadata } from "next";
import Link from "next/link";
import { myAllowance, myCreditValue, mySenderIds, myWarnWords, smsOverview } from "@/modules/messaging";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { SPACES } from "../departments";
import { SendView } from "./SendView";

export const metadata: Metadata = { title: "Send SMS" };

export default async function SendSms() {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const [senders, o, a, words, cv] = [await mySenderIds(g.actor), await smsOverview(g.actor), await myAllowance(g.actor), await myWarnWords(g.actor), await myCreditValue(g.actor)];
  const approved = senders.filter((s) => s.status === "approved").map((s) => ({ sender: s.sender, country: s.country, transactional: s.transactional }));
  const space = SPACES[g.department];
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">{space.name}</span><h1 className="display d-m">Send SMS</h1>
        <p className="lede">{space.sendHint} Type or paste up to 1,000 numbers, check the cost, then send.</p></div>
        <div className="ph-r"><Link className="btn ghost" href="/sms/campaigns?new=1">Send to a bigger list</Link></div></div>
      {!approved.length ? <section className="panel empty"><h2 className="h2">No approved sender name yet</h2>
        <span className="small">Every text goes out under a name we approved for your business. {g.manage ? "Ask for one first; it usually takes a day." : "Ask the owner or a marketing lead to request one."}</span>
        {g.manage && <Link className="btn ghost" href="/sms/senders">Request a sender name</Link>}</section>
      : a.kind === "none" ? <section className="panel empty"><h2 className="h2">You don’t have an SMS allowance yet</h2>
        <span className="small">The owner decides how much SMS each person can send. Ask them for an allowance, then come back here.</span>
        <Link className="btn ghost" href="/sms/reports">See your reports</Link></section>
      : <SendView senders={approved} transactionalOn={o.transactional} balanceUcr={o.balanceUcr} allowance={{ kind: a.kind, leftUcr: a.leftUcr }} canTopUp={g.canTopUp} warnWords={words} creditValue={cv} />}
    </div>
  );
}
