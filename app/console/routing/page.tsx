/**
 * Page `/console/routing`. Permission checked on the server: `integrations.manage`.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { businesses, platformRoute, routingRules } from "@/platform/admin/console";
import { costPerLead, LABELS, LEAD_PRICE, marginPerLead, matchRate, PLATFORM_CAPABILITIES, savings } from "@/platform/integrations/routing";
import { RoutingView, type RoutingProps } from "./RoutingView";

export const metadata: Metadata = { title: "Provider routing" };

/**
 * Design: flow-sa-13-platrouting. Two levels (2026-12-08): the platform default every business follows, and each
 * business's own choices, which win over it. Each row marks what a business follows from the platform default.
 */
export default async function Routing() {
  const actor = await requireActor("integrations.manage");
  const props = await withPlatform({ userId: actor.userId }, async (q): Promise<RoutingProps> => {
    const list = await businesses(q);
    const rules = await routingRules(q);
    const platform = await platformRoute(q);
    const n = list.length || 1;
    const avg = list.reduce((a, b) => a + costPerLead(b.route), 0) / n;
    const match = list.reduce((a, b) => a + matchRate(b.route), 0) / n;
    const sug = list.filter((b) => !b.suspended).flatMap((b) => savings(b.route).map((s) => ({ tenantId: b.id, title: `${b.name}: ${s.title}`, line: `Saves ${s.savesCents.toFixed(1)}¢ on every verified lead`, patch: s.patch as Record<string, string> })));
    return {
      kpis: [
        ["Average cost per lead", `${(avg * 100).toFixed(1)}¢`, `businesses pay ${Math.round(LEAD_PRICE * 100)}¢`], ["People found", `${Math.round(match * 100)}%`, "of lookups"],
        ["Margin per lead", `${Math.round(((LEAD_PRICE - avg) / LEAD_PRICE) * 100)}%`, "average"], ["Savings found", String(sug.length), sug.length ? "ready to review" : "all done"],
      ],
      rows: list.map((b) => ({ id: b.id, name: b.name, ...b.route, own: b.overrides, cost: `${(costPerLead(b.route) * 100).toFixed(1)}¢`, found: `${Math.round(matchRate(b.route) * 100)}%`, margin: marginPerLead(b.route) })),
      suggestions: sug,
      rules: { failover: rules.failover !== false, weekly: rules.weekly !== false },
      defaultLine: PLATFORM_CAPABILITIES.map((k) => platform[k]).join(", "),
      platform: PLATFORM_CAPABILITIES.map((k) => ({ key: k, label: LABELS[k][0], value: platform[k], following: list.filter((b) => !b.overrides.includes(k)).length })),
      platformCost: `${(costPerLead(platform) * 100).toFixed(1)}¢`,
    };
  });
  return <RoutingView {...props} />;
}
