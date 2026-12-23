/**
 * Page `/sms/campaigns/[id]`. Permission checked on the server: `sms.send` (via smsPage; others see the
 * permission-denied state).
 *
 * Design mk-03 to mk-06 (campaign builder steps 2 and 3, and a sending campaign): a draft takes its numbers and shows
 * the cost per network before Send; a started campaign shows how far it has gone, with pause, resume and stop. The
 * campaign is read through the business's own row-level security, so another business's id is simply not found.
 */

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getCampaign, listContactGroups } from "@/products/messaging/messaging";
import { NoSms } from "../../NoSms";
import { smsPage } from "../../guard";
import { CampaignView } from "./CampaignView";

export const metadata: Metadata = { title: "SMS campaign" };

export default async function SmsCampaign({ params }: { params: Promise<{ id: string }> }) {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const { id } = await params;
  const c = await getCampaign(g.actor, id);
  if (!c) notFound();
  // The address book's groups, for adding numbers to a draft (only the groups this person may see).
  const groups = c.status === "draft" ? (await listContactGroups(g.actor)).filter((x) => x.size > 0).map((x) => ({ id: x.id, name: x.name, size: x.size })) : [];
  return <CampaignView c={c} canTopUp={g.canTopUp} groups={groups} />;
}
