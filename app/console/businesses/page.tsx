/**
 * Page `/console/businesses`. Permission checked on the server: `business.manage_all`.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { businesses, monthRange } from "@/platform/admin/console";
import { formatBytes, storageByBusiness } from "@/platform/admin/storage";
import { BusinessesView, type BizRow } from "./BusinessesView";

export const metadata: Metadata = { title: "Businesses" };

/** Design: flow-sa-04-platcustomers. "Data held" comes from platform/admin/storage.ts (numbers only, platform only). */
export default async function Businesses() {
  const actor = await requireActor("business.manage_all");
  const rows = await withPlatform({ userId: actor.userId }, async (q) => {
    const [from, to] = monthRange(0);
    const list = await businesses(q, { from, to });
    const held = await storageByBusiness(q);
    return list.map<BizRow>((b) => {
      const dataBytes = held.get(b.id)?.totalBytes ?? 0;
      return {
      id: b.id, name: b.name, city: b.city, owner: b.owner, plan: b.plan, users: b.users, seats: b.seats,
      balance: b.balance, revenue: b.revenue, margin: b.margin, status: b.status, dataBytes, dataHeld: formatBytes(dataBytes),
      };
    });
  });
  return <BusinessesView rows={rows} />;
}
