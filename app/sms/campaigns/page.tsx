/**
 * Page `/sms/campaigns`. Permission checked on the server: `sms.send` (via smsPage; others see the permission-denied state).
 *
 * Design mk-05 (campaigns list) and step 1 of the builder (mk-03, mk-07): the business's campaigns, and the form that
 * starts a new one under any sender name the business types (owner, 22 Dec 2026; registered names are suggested). `?new=1` opens the form.
 */

import type { Metadata } from "next";
import { listCampaigns, mySenderIds, myWarnWords, smsOverview } from "@/products/messaging/messaging";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { CampaignsView } from "./CampaignsView";

export const metadata: Metadata = { title: "SMS campaigns" };

export default async function SmsCampaigns({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const [campaigns, senders, o, words] = [await listCampaigns(g.actor), await mySenderIds(g.actor), await smsOverview(g.actor), await myWarnWords(g.actor)];
  return <CampaignsView campaigns={campaigns} openNew={(await searchParams).new === "1"} transactionalOn={o.transactional}
    senders={senders.filter((s) => s.status === "approved").map((s) => ({ sender: s.sender, country: s.country }))} warnWords={words} />;
}
