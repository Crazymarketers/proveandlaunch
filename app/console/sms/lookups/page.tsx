/**
 * Page `/console/sms/lookups`. Permission checked on the server: `platform.sms.manage`.
 *
 * Number lookups (HLR / MNP, finding IND-024 G10, migration 0120): which network numbers waiting in campaigns are on
 * today, so moved numbers are routed by their real network. Counts only, never a number. Loading and error states come
 * from the SMS gateway layout's loading.tsx and the console's error boundary.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { lookupConsole, smsTabCounts } from "@/products/messaging/messaging";
import { SmsTabs } from "../SmsTabs";
import { LookupsView } from "./LookupsView";

export const metadata: Metadata = { title: "SMS number lookups" };

export default async function SmsLookups() {
  const actor = await requireActor("platform.sms.manage");
  const [data, counts] = [await lookupConsole(actor), await smsTabCounts(actor)];
  return <LookupsView {...data}
    tabs={<SmsTabs on="lookups" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests }} />} />;
}
