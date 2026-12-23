/**
 * Page `/console/sms/queues`. Permission checked on the server: `platform.sms.manage`.
 *
 * Queues and speed (owner, 20 Dec 2026: "queuing option, every option that a super admin should have"): what is
 * waiting, every campaign sending or paused across businesses (pause, resume, stop, slow down), each business's
 * campaign limits, and the gateway-wide rules: the one re-send of quiet messages, route failure alerts and the
 * quality bar that moves weak partners back. Routing order and prices stay on the Routes & prices tab.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { listTenants } from "@/platform/identity/directory";
import { demotionSettings, failureAlertSettings, gatewayOverview, listCampaignLimits, platformCampaigns, resendSettings, smsTabCounts } from "@/products/messaging/messaging";
import { SmsTabs } from "../SmsTabs";
import { QueuesView } from "./QueuesView";

export const metadata: Metadata = { title: "SMS queues and speed" };

export default async function SmsQueues() {
  const actor = await requireActor("platform.sms.manage");
  const businesses = (await withPlatform({ userId: actor.userId }, (q) => listTenants(q))).filter((t) => t.products.sms).map((t) => ({ id: t.id, name: t.name }));
  const [o, campaigns, limits, resend, alerts, demotion, counts] = [await gatewayOverview(actor), await platformCampaigns(actor),
    await listCampaignLimits(actor, businesses.map((b) => b.id)), await resendSettings(actor), await failureAlertSettings(actor),
    await demotionSettings(actor), await smsTabCounts(actor)];
  return <QueuesView overview={{ waiting: o.waiting, held: o.held, oldestWaiting: o.oldestWaiting, acceptedLastHour: o.acceptedLastHour }}
    campaigns={campaigns} limits={limits} businesses={businesses} resend={resend} alerts={alerts} demotion={demotion}
    tabs={<SmsTabs on="queues" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests }} />} />;
}
