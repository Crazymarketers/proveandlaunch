/**
 * Page `/console/sms/resellers`. Permission checked on the server: `business.manage_all` (and `platform.sms.manage` for
 * the SMS tab counts).
 *
 * Resellers (BetaSMS spec phase 3): which businesses sell our SMS credits to their own customers, their limits, their
 * customers, and the monthly fee by traffic. Loading and error states come from the SMS gateway layout's loading.tsx
 * and the console's error boundary.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { resellersConsole } from "@/modules/billing/resellers";
import { smsTabCounts } from "@/modules/messaging";
import { SmsTabs } from "../SmsTabs";
import { ResellersConsoleView } from "./ResellersConsoleView";

export const metadata: Metadata = { title: "Resellers" };

export default async function ConsoleResellers() {
  const actor = await requireActor("business.manage_all");
  const [r, counts] = [await resellersConsole(actor), await smsTabCounts(actor)];
  return <ResellersConsoleView r={r}
    tabs={<SmsTabs on="resellers" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests, resellers: r.resellers.length }} />} />;
}
