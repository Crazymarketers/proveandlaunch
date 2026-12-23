/**
 * Page `/console/sms/ussd`. Permission checked on the server: `platform.sms.manage`.
 *
 * USSD menus (BetaSMS spec phase 5d, migration 0104): the price per session, the codes we hold with the networks and
 * which business's menu each is given to, menus waiting for a code, and 30 days of dials per business (counts only:
 * never callers or answers). Which USSD partner carries the codes is set on Console → Integrations like every other
 * provider. Loading and error states come from the SMS gateway layout's loading.tsx and the console's error boundary.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { listTenants } from "@/platform/identity/directory";
import { smsTabCounts, ussdConsole } from "@/products/messaging/messaging";
import { SmsTabs } from "../SmsTabs";
import { UssdConsole } from "./UssdConsole";

export const metadata: Metadata = { title: "USSD" };

export default async function SmsUssdConsole() {
  const actor = await requireActor("platform.sms.manage");
  const [data, counts, tenants] = [await ussdConsole(actor), await smsTabCounts(actor), await withPlatform({ userId: actor.userId }, (q) => listTenants(q))];
  const name = new Map(tenants.map((t) => [t.id, t.name]));
  const business = (id: string | null) => (id ? name.get(id) ?? "A business" : null);
  return <UssdConsole priceUcr={data.priceUcr} codes={data.codes.map((c) => ({ ...c, business: business(c.tenantId) }))}
    requests={data.requests.map((r) => ({ ...r, business: business(r.tenantId)! }))} traffic={data.traffic.map((r) => ({ ...r, business: business(r.tenantId)! }))}
    tabs={<SmsTabs on="ussd" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests, ussd: data.requests.length }} />} />;
}
