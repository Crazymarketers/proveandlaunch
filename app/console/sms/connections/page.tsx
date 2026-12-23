/**
 * Page `/console/sms/connections`. Permission checked on the server: `platform.sms.manage`.
 *
 * SMPP & HTTP (owner, 20 Dec 2026: "every option a super admin should have, both for SMPP and HTTP"): the SMPP logins
 * we issue to businesses (make, change addresses and speed, lock, new password), every business's HTTP API keys (speed,
 * message types, revoke) and where each sends its delivery reports. Passwords and keys are never shown here: a new
 * SMPP password is shown once when made; a key's secret only the business ever saw.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { listTenants } from "@/platform/identity/directory";
import { listAllApiKeys, listAllWebhooks, listSmppLogins, smsTabCounts } from "@/products/messaging/messaging";
import { SmsTabs } from "../SmsTabs";
import { ConnectionsView } from "./ConnectionsView";

export const metadata: Metadata = { title: "SMS SMPP and HTTP" };

export default async function SmsConnections({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const actor = await requireActor("platform.sms.manage");
  const sp = await searchParams;
  const businesses = (await withPlatform({ userId: actor.userId }, (q) => listTenants(q))).filter((t) => t.products.sms).map((t) => ({ id: t.id, name: t.name }));
  // Only a business from the list narrows the page, so a made-up address value never reaches a query.
  const tenant = businesses.find((b) => b.id === sp.tenant)?.id;
  const [logins, keys, hooks, counts] = [await listSmppLogins(actor, tenant), await listAllApiKeys(actor, tenant), await listAllWebhooks(actor), await smsTabCounts(actor)];
  return <ConnectionsView logins={logins} keys={keys} hooks={tenant ? hooks.filter((h) => h.tenantId === tenant) : hooks} businesses={businesses} tenant={tenant ?? ""}
    tabs={<SmsTabs on="connections" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests }} />} />;
}
