/**
 * Page `/console/sms/notices`. Permission checked on the server: `platform.sms.manage`.
 *
 * Banners & alerts (BetaSMS spec phase 4a, migration 0099): banners shown above every SMS page of every business, or
 * chosen ones (a delivery problem, news, an offer), and our alert levels: a campaign or a business's day over N
 * credits raises an alert under Security, and the standard low-balance level for owners who haven't chosen one.
 * Loading and error states come from the SMS gateway layout's loading.tsx and the console's error boundary.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { businessFeatures, listBanners, noticeSettings, smsTabCounts } from "@/products/messaging/messaging";
import { SmsTabs } from "../SmsTabs";
import { NoticesView } from "./NoticesView";

export const metadata: Metadata = { title: "SMS banners and alerts" };

export default async function ConsoleSmsNotices() {
  const actor = await requireActor("platform.sms.manage");
  const [banners, settings, businesses, counts] = [await listBanners(actor), await noticeSettings(actor), await businessFeatures(actor), await smsTabCounts(actor)];
  return <NoticesView banners={banners} settings={settings} businesses={businesses.map((b) => ({ id: b.tenantId, name: b.name }))}
    tabs={<SmsTabs on="notices" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests, notices: banners.filter((b) => b.live).length }} />} />;
}
