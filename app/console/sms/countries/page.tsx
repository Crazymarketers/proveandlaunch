/**
 * Page `/console/sms/countries`. Permission checked on the server: `platform.sms.manage`.
 *
 * Owner, 13 Dec 2026: networks carry a reply only to a short code or a phone number, never to a sender name, and
 * countries differ. The super admin sets per country whether people can text back, to which kind of number, and
 * whether STOP and HELP are answered for us. A STOP that arrives is honoured whatever is set here.
 *
 * Also (migration 0108, industry rules IND-019 and IND-021): each country's promotion hours, and the countries we
 * don't send to at all. Migration 0114 (IND-024, SMS pumping): the countries every business may send to, the ones
 * opened for one business, and the hourly traffic spike rule. Migration 0109: answers to HELP and STOP on or off for
 * everyone, and their daily total.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { autoReplySettings, countryReplies, countryRules, smsTabCounts, trafficGuard } from "@/products/messaging/messaging";
import { SmsTabs } from "../SmsTabs";
import { CountriesView } from "./CountriesView";
import { CountryRulesView } from "./CountryRulesView";
import { TrafficGuardView } from "./TrafficGuardView";
import { AutoReplySettingsView } from "./AutoReplySettingsView";

export const metadata: Metadata = { title: "SMS countries" };

export default async function SmsCountries() {
  const actor = await requireActor("platform.sms.manage");
  const [rows, rules, guard, answers, counts] = [await countryReplies(actor), await countryRules(actor), await trafficGuard(actor), await autoReplySettings(actor), await smsTabCounts(actor)];
  return (
    <>
      <CountriesView rows={rows} tabs={<SmsTabs on="countries" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests }} />} />
      <CountryRulesView hours={rules.hours} blocked={rules.blocked} />
      <TrafficGuardView g={guard} />
      <AutoReplySettingsView s={answers} />
    </>
  );
}
