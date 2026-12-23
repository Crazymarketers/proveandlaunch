/**
 * Page `/sms/senders`. Permission checked on the server: `sms.send` to see the list (via smsPage), and
 * `sms.manage` to ask for a name (the action checks it again).
 *
 * Design mk-08 (sender IDs): the business's sender names, approved first, with our note when one was refused, and the
 * request form. Transactional sending needs the name approved with documents (owner, 13 Dec 2026). Each network's own
 * answer is shown under the name (IND-024 G11, migration 0116), because Nigerian networks approve names one by one.
 */

import type { Metadata } from "next";
import { mySenderIds, mySenderNetworks } from "@/products/messaging/messaging";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { SendersView } from "./SendersView";

export const metadata: Metadata = { title: "SMS sender IDs" };

export default async function SmsSenders() {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const senders = await mySenderIds(g.actor);
  return <SendersView senders={senders} networks={await mySenderNetworks(g.actor, senders.map((x) => x.id))} manage={g.manage} />;
}
