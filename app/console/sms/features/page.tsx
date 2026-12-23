/**
 * Page `/console/sms/features`. Permission checked on the server: `platform.sms.manage`.
 *
 * SMS feature switches per business (BetaSMS spec phase 3b, migration 0098): switch single SMS features off for one
 * business, with a note saying why. Loading and error states come from the SMS gateway layout's loading.tsx and the
 * console's error boundary.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { businessFeatures, smsTabCounts } from "@/products/messaging/messaging";
import { SmsTabs } from "../SmsTabs";
import { FeaturesView } from "./FeaturesView";

export const metadata: Metadata = { title: "SMS feature switches" };

export default async function ConsoleSmsFeatures() {
  const actor = await requireActor("platform.sms.manage");
  const [rows, counts] = [await businessFeatures(actor), await smsTabCounts(actor)];
  return <FeaturesView rows={rows}
    tabs={<SmsTabs on="features" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests, features: rows.filter((r) => r.off.length).length }} />} />;
}
