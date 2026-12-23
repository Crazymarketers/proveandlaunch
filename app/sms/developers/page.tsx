/**
 * Page `/sms/developers`. Permission checked on the server: `sms.send` (anyone who sends SMS; others see the
 * permission-denied state). The team's sign-ins need `sms.allocate` (the owner), old API keys and the webhook need
 * `sms.manage`; each list is read only when the person has that permission.
 *
 * One platform SMS API (owner, 21 Dec 2026, migration 0106): nobody makes API keys. Each person signs in to the HTTP
 * API and SMPP with their own SMS username and the SMS password the owner sets for them (shown once). The page shows
 * the person's own sign-in, the owner's list to set, reset or switch off everyone's, the delivery report webhook and
 * any old keys (all revoked by 0106). No password, key or secret is ever read back from the database.
 */

import type { Metadata } from "next";
import { getWebhook, listApiKeys, mySmsSignin, smsSignins } from "@/products/messaging/messaging";
import { roleLabel } from "@/platform/identity/permissions";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { DevelopersView } from "./DevelopersView";

export const metadata: Metadata = { title: "SMS developers" };

export default async function SmsDevelopers() {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const mine = await mySmsSignin(g.actor);
  const team = g.allocate ? (await smsSignins(g.actor)).map((s) => ({ ...s, roleName: roleLabel(s.role as never) })) : null;
  const keys = g.manage ? (await listApiKeys(g.actor)).filter((k) => k.status === "active") : [];
  const webhook = g.manage ? await getWebhook(g.actor) : null;
  return <DevelopersView mine={mine} team={team} keys={keys} webhook={webhook ? { url: webhook.url } : null} />;
}
