/**
 * Page `/console/sms/senders`. Permission checked on the server: `platform.sms.manage`.
 *
 * Design sa-06 (sender ID review) with the owner's 13 Dec decisions: transactional messages need three things, the
 * business switched on for them by the super admin, a sender name approved for them after its documents were checked,
 * and a route that carries that name. This page holds the first two. Approved names also carry each network's answer,
 * the date on the letter of authorisation and the registry reference (IND-024 G11, migration 0116).
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { listTenants } from "@/platform/identity/directory";
import { listSenderIds, listTransactionalBusinesses, SENDER_DOCUMENTS, senderRegistryDetails, smsTabCounts } from "@/products/messaging/messaging";
import { SmsTabs } from "../SmsTabs";
import { SendersView } from "./SendersView";

export const metadata: Metadata = { title: "SMS sender IDs" };

export default async function SmsSenders() {
  const actor = await requireActor("platform.sms.manage");
  const [senders, txn, counts] = [await listSenderIds(actor), await listTransactionalBusinesses(actor), await smsTabCounts(actor)];
  const registry = await senderRegistryDetails(actor, senders.filter((x) => x.status === "approved").map((x) => x.id));
  const businesses = (await withPlatform({ userId: actor.userId }, (q) => listTenants(q))).filter((t) => t.products.sms).map((t) => ({ id: t.id, name: t.name }));
  return <SendersView senders={senders} registry={registry} transactional={txn} businesses={businesses} documents={[...SENDER_DOCUMENTS]}
    tabs={<SmsTabs on="senders" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests }} />} />;
}
