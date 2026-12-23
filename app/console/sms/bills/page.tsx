/**
 * Page `/console/sms/bills`. Permission checked on the server: `platform.sms.manage`.
 *
 * Airtime and bills (BetaSMS spec phase 5c, migration 0103): which businesses may buy (off unless switched on, S-314),
 * the products they can buy (with our fee), the daily limit, code threshold and settling days, orders whose outcome is unclear (decide them after checking the provider's records), and
 * 30 days of purchases per business. Which provider buys is set on Console → Integrations like every other provider.
 * Loading and error states come from the SMS gateway layout's loading.tsx and the console's error boundary.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { listTenants } from "@/platform/identity/directory";
import { billBusinesses, billOrdersForReview, billProducts, billSettings, billTraffic, smsTabCounts } from "@/products/messaging/messaging";
import { SmsTabs } from "../SmsTabs";
import { BillsConsole } from "./BillsConsole";

export const metadata: Metadata = { title: "Airtime and bills" };

export default async function SmsBillsConsole() {
  const actor = await requireActor("platform.sms.manage");
  const [products, settings, review, traffic, enabled, counts, tenants] = [await billProducts(actor), await billSettings(actor), await billOrdersForReview(actor), await billTraffic(actor), await billBusinesses(actor),
    await smsTabCounts(actor), await withPlatform({ userId: actor.userId }, (q) => listTenants(q))];
  const name = new Map(tenants.map((t) => [t.id, t.name]));
  return <BillsConsole products={products} settings={settings} review={review.map((r) => ({ ...r, business: name.get(r.tenantId) ?? "A business" }))}
    traffic={traffic.map((r) => ({ ...r, name: name.get(r.tenantId) ?? "A business" }))}
    enabled={enabled.map((e) => ({ ...e, name: name.get(e.tenantId) ?? "A business" }))} tenants={tenants.map((x) => ({ id: x.id, name: x.name }))}
    tabs={<SmsTabs on="bills" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests, bills: review.filter((r) => r.status === "review").length }} />} />;
}
