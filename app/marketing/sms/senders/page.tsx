/**
 * Page `/marketing/sms/senders`. Permission checked on the server: `sms.send` to see the list (via smsPage), and
 * `sms.manage` to ask for a name (the action checks it again).
 *
 * Design mk-08 (sender IDs): the business's sender names, approved first, with our note when one was refused, and the
 * request form. Transactional sending needs the name approved with documents (owner, 13 Dec 2026).
 */

import type { Metadata } from "next";
import { mySenderIds } from "@/modules/messaging";
import { SmsTabs } from "../SmsTabs";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { SendersView } from "./SendersView";

export const metadata: Metadata = { title: "SMS sender IDs" };

export default async function SmsSenders() {
  const g = await smsPage();
  if (!g) return <NoSms />;
  return <SendersView senders={await mySenderIds(g.actor)} manage={g.manage} tabs={<SmsTabs on="senders" manage={g.manage} />} />;
}
