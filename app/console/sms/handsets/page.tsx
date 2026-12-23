/**
 * Page `/console/sms/handsets`. Permission checked on the server: `platform.sms.manage`.
 *
 * Test handsets (finding IND-024 G9, migration 0119): our own SIMs on each network receive short test texts through
 * every partner, and the results show which partners report "delivered" for texts that never arrive. Loading and
 * error states come from the SMS gateway layout's loading.tsx and the console's error boundary.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { smsTabCounts, testHandsets } from "@/products/messaging/messaging";
import { SmsTabs } from "../SmsTabs";
import { HandsetsView } from "./HandsetsView";

export const metadata: Metadata = { title: "SMS test handsets" };

export default async function SmsHandsets() {
  const actor = await requireActor("platform.sms.manage");
  const [data, counts] = [await testHandsets(actor), await smsTabCounts(actor)];
  return <HandsetsView {...data}
    tabs={<SmsTabs on="handsets" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests }} />} />;
}
