/**
 * Page `/console/routing/[tenantId]`, and `/console/routing/default` for the platform default. Permission checked on
 * the server: `integrations.manage`.
 */

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { businesses, platformRoute } from "@/platform/admin/console";
import { CAPABILITIES, COST, FOLLOW_DEFAULT, LABELS, LEAD_PRICE, MATCH, OPTIONS, PLATFORM_CAPABILITIES, type Capability } from "@/platform/integrations/routing";
import { RouteEdit, type RouteEditProps } from "./RouteEdit";

export const metadata: Metadata = { title: "Change routing" };

/** The note under each provider choice: coverage and cost for contact data, cost for the rest, whose lines for calls. */
const note = (k: Capability, o: string) => k === "voice" ? (o === "Telnyx" ? "Our lines" : "Their own lines")
  : k === "con" ? `Finds ${Math.round((MATCH[o] ?? 0.8) * 100)}% · ${(COST[o] * 100).toFixed(1)}¢` : COST[o] ? `${(COST[o] * 100).toFixed(1)}¢ each` : "No cost";

/** Design: flow-sa-14-routingedit. The same editor sets the platform default ("default") or one business's own choices. */
export default async function RoutingEdit({ params }: PageProps<"/console/routing/[tenantId]">) {
  const { tenantId } = await params;
  const actor = await requireActor("integrations.manage");
  const props = await withPlatform({ userId: actor.userId }, async (q): Promise<RouteEditProps | null> => {
    const list = await businesses(q);
    const platform = await platformRoute(q);
    const base = { prices: { cost: COST, match: MATCH, leadPrice: LEAD_PRICE }, options: list.map((x) => ({ id: x.id, name: x.name })), followDefault: FOLLOW_DEFAULT };
    if (tenantId === "default") {
      return {
        ...base, mode: "platform", id: "default", name: "Platform default", current: platform,
        slots: PLATFORM_CAPABILITIES.map((k) => ({ key: k, label: LABELS[k][0], seenAs: LABELS[k][1], options: OPTIONS[k].map((o) => ({ name: o, note: note(k, o) })) })),
      };
    }
    const b = list.find((x) => x.id === tenantId);
    if (!b) return null;
    return {
      ...base, mode: "business", id: b.id, name: b.name, current: b.route, platform,
      own: Object.fromEntries(b.overrides.map((k) => [k, b.route[k]])),
      slots: CAPABILITIES.map((k) => ({
        key: k, label: LABELS[k][0], seenAs: LABELS[k][1],
        // Calls and texts have no platform default: each business uses our lines or its own phone system.
        options: [...(k === "voice" ? [] : [{ name: FOLLOW_DEFAULT, note: `Uses ${platform[k]}` }]), ...OPTIONS[k].map((o) => ({ name: o, note: note(k, o) }))],
      })),
    };
  });
  if (!props) notFound();
  return <RouteEdit {...props} />;
}
