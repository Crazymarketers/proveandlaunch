/**
 * Page `/console/sms/words`. Permission checked on the server: `platform.sms.manage`.
 *
 * Spam and blocked words (owner, 20 Dec 2026: "give super admin the right to input spam words. If these users should
 * send that SMS, we will take their credit but never submit to the provider"). Only the super admin keeps this list;
 * businesses have none of their own and never see it. Loading and error states come from the SMS gateway layout's
 * loading.tsx and the console's error boundary.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { listWordRules, smsTabCounts } from "@/products/messaging/messaging";
import { SmsTabs } from "../SmsTabs";
import { WordsView } from "./WordsView";

export const metadata: Metadata = { title: "SMS spam and blocked words" };

export default async function SmsWords() {
  const actor = await requireActor("platform.sms.manage");
  const [{ rules, stopped }, counts] = [await listWordRules(actor), await smsTabCounts(actor)];
  return <WordsView rules={rules} stopped={stopped}
    tabs={<SmsTabs on="words" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests }} />} />;
}
