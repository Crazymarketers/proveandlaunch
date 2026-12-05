/**
 * Page `/console/routing/[tenantId]`. Permission checked on the server: `integrations.manage`.
 */

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { businesses } from "@/modules/admin/console";
import { CAPABILITIES, COST, LABELS, LEAD_PRICE, MATCH, OPTIONS } from "@/modules/integrations/routing";
import { RouteEdit, type RouteEditProps } from "./RouteEdit";

export const metadata: Metadata = { title: "Change routing" };

/** Design: flow-sa-14-routingedit */
export default async function RoutingEdit({ params }: PageProps<"/console/routing/[tenantId]">) {
  const { tenantId } = await params;
  const actor = await requireActor("integrations.manage");
  const props = await withPlatform({ userId: actor.userId }, async (q): Promise<RouteEditProps | null> => {
    const list = await businesses(q);
    const b = list.find((x) => x.id === tenantId);
    if (!b) return null;
    return {
      id: b.id, name: b.name, current: b.route, prices: { cost: COST, match: MATCH, leadPrice: LEAD_PRICE }, options: list.map((x) => ({ id: x.id, name: x.name })),
      slots: CAPABILITIES.map((k) => ({
        key: k, label: LABELS[k][0], seenAs: LABELS[k][1],
        options: OPTIONS[k].map((o) => ({ name: o, note: k === "voice" ? (o === "Telnyx" ? "Our lines" : "Their own lines") : k === "con" ? `Finds ${Math.round((MATCH[o] ?? 0.8) * 100)}% · ${(COST[o] * 100).toFixed(1)}¢` : COST[o] ? `${(COST[o] * 100).toFixed(1)}¢ each` : "No cost" })),
      })),
    };
  });
  if (!props) notFound();
  return <RouteEdit {...props} />;
}
