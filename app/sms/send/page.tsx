/**
 * Page `/sms/send`. Permission checked on the server: `sms.send` (via smsPage; others see the permission-denied state).
 *
 * The way to send (owner, 20 Dec 2026: "the staff should be able to send SMS"; laid out by the owner on 22 Dec 2026):
 * numbers typed with commas, or Bulk (a CSV, Excel or text file, or address-book groups); the message; Send now or
 * schedule; more messages each with their own time. Under the hood each message is a campaign like any other (same
 * sender, consent, opt-out, price and allowance checks on the server), so it shows in Campaigns and Reports.
 */

import type { Metadata } from "next";
import { PartLink as Link } from "@/components/parts/PartLink";
import { listContactGroups, mySendPrices, myAllowance, myCreditValue, mySenderIds, myWarnWords, smsOverview } from "@/products/messaging/messaging";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { SPACES } from "../departments";
import { SendView } from "./SendView";

export const metadata: Metadata = { title: "Send SMS" };

export default async function SendSms() {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const [senders, o, a, words, cv, book] = [await mySenderIds(g.actor), await smsOverview(g.actor), await myAllowance(g.actor), await myWarnWords(g.actor),
    await myCreditValue(g.actor), await listContactGroups(g.actor)];
  const prices = await mySendPrices(g.actor);
  const groups = book.map((b) => ({ id: b.id, name: b.name, size: b.size, networks: b.networks }));
  // Registered names are offered as suggestions; any name may be typed (owner, 22 Dec 2026, migration 0124).
  const approved = senders.filter((s) => s.status === "approved").map((s) => ({ sender: s.sender, country: s.country }));
  const space = SPACES[g.department];
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">{space.name}</span><h1 className="display d-m">Send SMS</h1>
        <p className="lede">{space.sendHint} Type the numbers or upload a list, write the message, then send it now or schedule it.</p></div></div>
      {a.kind === "none" ? <section className="panel empty"><h2 className="h2">You don’t have an SMS allowance yet</h2>
        <span className="small">The owner decides how much SMS each person can send. Ask them for an allowance, then come back here.</span>
        <Link className="btn ghost" href="/sms/reports">See your reports</Link></section>
      : <SendView senders={approved} groups={groups} prices={prices} transactionalOn={o.transactional} balanceUcr={o.balanceUcr} allowance={{ kind: a.kind, leftUcr: a.leftUcr }} canTopUp={g.canTopUp} warnWords={words} creditValue={cv} />}
    </div>
  );
}
