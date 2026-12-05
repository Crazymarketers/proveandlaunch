/**
 * Page `/console/products`. Permission checked on the server: `integrations.manage`.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { businesses, partners } from "@/modules/admin/console";
import { ProductsView, type ProductsProps } from "./ProductsView";

export const metadata: Metadata = { title: "Products & partners" };

/** Design: flow-sa-07-platproducts. Partner names show here because this is the platform console only. */
export default async function Products() {
  const actor = await requireActor("integrations.manage");
  const props = await withPlatform({ userId: actor.userId }, async (q): Promise<ProductsProps> => {
    const list = await businesses(q);
    const pts = await partners(q, list);
    return {
      businesses: list.map((b) => ({ id: b.id, name: b.name, owner: b.owner, plan: b.plan, status: b.status, ideas: b.products.ideas, sales: b.products.sales })),
      partners: pts.map((p) => ({ key: p.key, name: p.name, pillar: p.pillar, usedFor: p.usedFor, seenAs: p.seenAs, keyType: p.keyType, calls: p.health.calls, cost: p.cost, status: p.status })),
    };
  });
  return <ProductsView {...props} />;
}
