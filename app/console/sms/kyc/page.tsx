/**
 * Page `/console/sms/kyc`. Permission checked on the server: `business.manage_all` (and `platform.sms.manage` for the
 * SMS tab counts).
 *
 * ID checks (BetaSMS spec phase 3b, migration 0098): requests waiting for review with their papers (each opening is
 * audited), approve or refuse with a note, recent decisions, and the levels with what each needs and allows. Loading
 * and error states come from the SMS gateway layout's loading.tsx and the console's error boundary.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { kycConsole } from "@/platform/identity/kyc";
import { smsTabCounts } from "@/products/messaging/messaging";
import { SmsTabs } from "../SmsTabs";
import { KycConsoleView } from "./KycConsoleView";

export const metadata: Metadata = { title: "ID checks" };

export default async function ConsoleKyc() {
  const actor = await requireActor("business.manage_all");
  const [k, counts] = [await kycConsole(actor), await smsTabCounts(actor)];
  return <KycConsoleView k={k}
    tabs={<SmsTabs on="kyc" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests, kyc: k.waiting.length }} />} />;
}
