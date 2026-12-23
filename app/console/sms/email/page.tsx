/**
 * Page `/console/sms/email`. Permission checked on the server: `platform.sms.manage`.
 *
 * Email newsletters (BetaSMS spec phase 5b, migration 0102): the price per email, the From addresses businesses asked
 * for (approve once the domain is set up with the email partner, or refuse with a note), and 30 days of newsletters
 * per business, and businesses paused for spam complaints (lift once talked through; migration 0118). Which partner sends is set on Console → Integrations like every other provider. Loading and error
 * states come from the SMS gateway layout's loading.tsx and the console's error boundary.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { listTenants } from "@/platform/identity/directory";
import { consoleEmailPauses, consoleEmailSenders, emailPrice, emailTraffic, smsTabCounts } from "@/products/messaging/messaging";
import { SmsTabs } from "../SmsTabs";
import { EmailConsole } from "./EmailConsole";

export const metadata: Metadata = { title: "Email newsletters" };

export default async function SmsEmailConsole() {
  const actor = await requireActor("platform.sms.manage");
  const [price, senders, traffic, counts, pauses, tenants] = [await emailPrice(actor), await consoleEmailSenders(actor), await emailTraffic(actor), await smsTabCounts(actor), await consoleEmailPauses(actor),
    await withPlatform({ userId: actor.userId }, (q) => listTenants(q))];
  const name = new Map(tenants.map((t) => [t.id, t.name]));
  return <EmailConsole priceUcr={price} senders={senders.map((s) => ({ ...s, business: name.get(s.tenantId) ?? "A business" }))}
    traffic={traffic.map((r) => ({ ...r, name: name.get(r.tenantId) ?? "A business" }))}
    pauses={pauses.map((p) => ({ ...p, business: name.get(p.tenantId) ?? "A business" }))}
    tabs={<SmsTabs on="email" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests, email: senders.filter((s) => s.status === "pending").length }} />} />;
}
