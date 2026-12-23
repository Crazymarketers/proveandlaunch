/**
 * Page `/console/sms/partners`. Permission checked on the server: `platform.sms.manage`.
 *
 * Design sa-02 (upstream connectors): every partner we send through, whether its connections are up, the last day's
 * delivery, and the forms to add one, set its password, record its prices and pause it. `?add=1` opens the add form.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { listPartners, smsTabCounts } from "@/products/messaging/messaging";
import { SmsTabs } from "../SmsTabs";
import { PartnersView } from "./PartnersView";

export const metadata: Metadata = { title: "SMS partners" };

export default async function SmsPartners({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const actor = await requireActor("platform.sms.manage");
  const [partners, counts] = [await listPartners(actor), await smsTabCounts(actor)];
  const add = (await searchParams).add === "1";
  return <PartnersView partners={partners} openAdd={add}
    tabs={<SmsTabs on="partners" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests }} />} />;
}
