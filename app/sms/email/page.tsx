/**
 * Page `/sms/email`. Permission checked on the server: `sms.send` (via smsPage); asking for a From address needs
 * `sms.manage` (checked again in the action). Which newsletters a person sees is row-level security on
 * messaging.newsletters: their own, and every one for the owner and marketing lead.
 *
 * Email newsletters (BetaSMS spec phase 5b, migration 0102): the newsletters with open and click rates, the From
 * addresses, and one primary action: write a newsletter. Loading and error states come from the SMS layout.
 */

import type { Metadata } from "next";
import { myEmailPaused, myEmailPrice, myEmailSenders, myNewsletters } from "@/products/messaging/messaging";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { EmailView } from "./EmailView";

export const metadata: Metadata = { title: "Email newsletters" };

export default async function SmsEmail() {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const [newsletters, senders, price, paused] = [await myNewsletters(g.actor), await myEmailSenders(g.actor), await myEmailPrice(g.actor), await myEmailPaused(g.actor)];
  return <EmailView newsletters={newsletters} senders={senders} priceUcr={price} manage={g.manage} paused={paused} />;
}
