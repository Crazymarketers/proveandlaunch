/**
 * Page `/console/businesses`. Permission checked on the server: `business.manage_all`.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { businesses, monthRange } from "@/modules/admin/console";
import { BusinessesView, type BizRow } from "./BusinessesView";

export const metadata: Metadata = { title: "Businesses" };

/** Design: flow-sa-04-platcustomers */
export default async function Businesses() {
  const actor = await requireActor("business.manage_all");
  const rows = await withPlatform({ userId: actor.userId }, async (q) => {
    const [from, to] = monthRange(0);
    const list = await businesses(q, { from, to });
    return list.map<BizRow>((b) => ({
      id: b.id, name: b.name, city: b.city, owner: b.owner, plan: b.plan, users: b.users, seats: b.seats,
      balance: b.balance, revenue: b.revenue, margin: b.margin, status: b.status,
    }));
  });
  return <BusinessesView rows={rows} />;
}
