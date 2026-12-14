/**
 * Page `/marketing/sms/developers`. Permission checked on the server: `sms.manage` (others see the permission-denied
 * state; the tab is hidden from them too, but hiding is never the control).
 *
 * Design mk-10 (developers): HTTP API keys (made and shown once, revoked for good), the delivery report webhook and its
 * signing secret (shown once), and the business's SMPP logins, which we issue (read-only here). No secret is ever read
 * back from the database: only key prefixes and the webhook address are shown.
 */

import type { Metadata } from "next";
import { getWebhook, listApiKeys, listSmppLogins } from "@/modules/messaging";
import { SmsTabs } from "../SmsTabs";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { DevelopersView } from "./DevelopersView";

export const metadata: Metadata = { title: "SMS developers" };

export default async function SmsDevelopers() {
  const g = await smsPage();
  if (!g) return <NoSms />;
  if (!g.manage) return <NoSms managers />;
  const [keys, webhook, logins] = [await listApiKeys(g.actor), await getWebhook(g.actor), await listSmppLogins(g.actor)];
  return <DevelopersView keys={keys} webhook={{ url: webhook.url }} logins={logins.map((l) => ({ id: l.id, systemId: l.systemId, label: l.label, tps: l.tps, status: l.status, lastBindAt: l.lastBindAt }))}
    tabs={<SmsTabs on="developers" manage />} />;
}
