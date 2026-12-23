/**
 * Page `/console/sms/routes`. Permission checked on the server: `platform.sms.manage`.
 *
 * Design sa-03 and sa-09 (routes and rate cards), with the owner's 13 Dec decisions: each route is an ordered list of
 * partners (2 or 3 failovers, room for more), each with its own markup on its buying price, and a list of the sender
 * names it may carry. The credit value and exchange rates that turn buying prices into credits are set here too.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { listTenants } from "@/platform/identity/directory";
import { creditValue, listFxRates, listPartners, listRoutes, smsTabCounts } from "@/products/messaging/messaging";
import { SmsTabs } from "../SmsTabs";
import { RoutesView } from "./RoutesView";

export const metadata: Metadata = { title: "SMS routes & prices" };

export default async function SmsRoutes() {
  const actor = await requireActor("platform.sms.manage");
  const [routes, partners, credit, fx, counts] = [await listRoutes(actor), await listPartners(actor), await creditValue(actor), await listFxRates(actor), await smsTabCounts(actor)];
  // Only businesses with the SMS add-on can have a route of their own.
  const businesses = (await withPlatform({ userId: actor.userId }, (q) => listTenants(q))).filter((t) => t.products.sms).map((t) => ({ id: t.id, name: t.name }));
  return <RoutesView routes={routes} partners={partners.map((p) => ({ id: p.id, name: p.name, status: p.status, currency: p.currency }))}
    businesses={businesses} credit={credit} fx={fx}
    tabs={<SmsTabs on="routes" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests }} />} />;
}
