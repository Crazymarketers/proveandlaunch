/**
 * Page `/marketing/sms/campaigns`. Permission checked on the server: `sms.send` (via smsPage; others see the permission-denied state).
 *
 * Design mk-05 (campaigns list) and step 1 of the builder (mk-03, mk-07): the business's campaigns, and the form that
 * starts a new one from an approved sender name. `?new=1` opens the form.
 */

import type { Metadata } from "next";
import { listCampaigns, mySenderIds, smsOverview } from "@/modules/messaging";
import { SmsTabs } from "../SmsTabs";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { CampaignsView } from "./CampaignsView";

export const metadata: Metadata = { title: "SMS campaigns" };

export default async function SmsCampaigns({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const [campaigns, senders, o] = [await listCampaigns(g.actor), await mySenderIds(g.actor), await smsOverview(g.actor)];
  return <CampaignsView campaigns={campaigns} openNew={(await searchParams).new === "1"} transactionalOn={o.transactional}
    senders={senders.filter((s) => s.status === "approved").map((s) => ({ sender: s.sender, country: s.country, transactional: s.transactional }))}
    manage={g.manage} tabs={<SmsTabs on="campaigns" manage={g.manage} />} />;
}
