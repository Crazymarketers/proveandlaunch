/**
 * Page `/console/sms/voice`. Permission checked on the server: `platform.sms.manage`.
 *
 * Voice SMS (BetaSMS spec phase 5a, migration 0101): the price per 30 seconds by calling code, which every business
 * pays for a call, and the last 30 days of voice sends per business. Which voice partner places the calls is set on
 * Console → Integrations like every other provider. Loading and error states come from the SMS gateway layout's
 * loading.tsx and the console's error boundary.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { listTenants } from "@/platform/identity/directory";
import { smsTabCounts, voicePrices, voiceTraffic } from "@/products/messaging/messaging";
import { SmsTabs } from "../SmsTabs";
import { VoiceConsole } from "./VoiceConsole";

export const metadata: Metadata = { title: "Voice SMS" };

export default async function SmsVoiceConsole() {
  const actor = await requireActor("platform.sms.manage");
  const [prices, traffic, counts, tenants] = [await voicePrices(actor), await voiceTraffic(actor), await smsTabCounts(actor),
    await withPlatform({ userId: actor.userId }, (q) => listTenants(q))];
  const name = new Map(tenants.map((t) => [t.id, t.name]));
  return <VoiceConsole prices={prices} traffic={traffic.map((r) => ({ ...r, name: name.get(r.tenantId) ?? "A business" }))}
    tabs={<SmsTabs on="voice" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests }} />} />;
}
