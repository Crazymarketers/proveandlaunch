/**
 * Page `/console/sms/countries`. Permission checked on the server: `platform.sms.manage`.
 *
 * Owner, 13 Dec 2026: networks carry a reply only to a short code or a phone number, never to a sender name, and
 * countries differ. The super admin sets per country whether people can text back, to which kind of number, and
 * whether STOP and HELP are answered for us. A STOP that arrives is honoured whatever is set here.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { countryReplies, smsTabCounts } from "@/modules/messaging";
import { SmsTabs } from "../SmsTabs";
import { CountriesView } from "./CountriesView";

export const metadata: Metadata = { title: "SMS replies by country" };

export default async function SmsCountries() {
  const actor = await requireActor("platform.sms.manage");
  const [rows, counts] = [await countryReplies(actor), await smsTabCounts(actor)];
  return <CountriesView rows={rows} tabs={<SmsTabs on="countries" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests }} />} />;
}
