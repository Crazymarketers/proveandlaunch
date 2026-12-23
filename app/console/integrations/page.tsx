/**
 * Page `/console/integrations`. Design: flow-sa-10-platintegrations. Every partner's status, key check and switch, for the super admin only (it names providers).
 * Permission checked on the server: `integrations.manage`.
 */
import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { deliveries, partners } from "@/platform/admin/console";
import { when } from "@/shared/format";
import { can } from "@/platform/identity/permissions";
import { engines } from "@/products/prove/research/console";
import { ASSISTANT_TOOLS, isAssistantPartner } from "@/platform/integrations/live";
import { IntegrationsView, type IntegrationsProps } from "./IntegrationsView";

export const metadata: Metadata = { title: "Integrations" };

export default async function Integrations() {
  const actor = await requireActor("integrations.manage");
  const props = await withPlatform({ userId: actor.userId }, async (q): Promise<IntegrationsProps> => {
    const pts = await partners(q);
    const hooks = await deliveries(q);
    const byKey = new Map(pts.map((p) => [p.key, p]));
    return {
      // The personal assistant's tools have their own panel below, with licence and where each one runs.
      partners: pts.filter((p) => !isAssistantPartner(p.key)).map((p) => ({ key: p.key, name: p.name, usedFor: p.usedFor, status: p.status, balance: p.health.balance.label, sync: p.paused ? "Paused" : p.health.lastSync,
        errors: p.health.errors24h, cost: p.cost, mask: p.revoked ? "Revoked" : p.mask })),
      hooks: hooks.map((h) => ({ id: h.id, title: `${h.event} to ${h.target}`, line: `${h.error} · ${when(h.at)}`, delivered: h.delivered })),
      assistant: ASSISTANT_TOOLS.map((t) => {
        const p = byKey.get(t.key);
        return { key: t.key, name: t.name, role: t.role, kind: t.kind, phase: t.phase, licence: t.license.spdx === "Commercial" ? "Paid service" : t.license.spdx,
          pinned: t.upstream.pinned, status: t.kind === "library" ? null : (p?.status ?? "Not connected"), mask: p && !p.revoked && p.mask.includes("••••") ? p.mask : null,
          hasPage: !!p, next: t.next };
      }),
    };
  });
  // The simulation engines, from the research module's own console read (health is a live check of each service).
  // Shown here for one view of every connection; they are switched on, off and rolled back in Research engines.
  const eng = can(actor, "platform.research") ? await engines(actor) : null;
  return <IntegrationsView {...props} engines={eng && eng.map((e) => ({ key: e.key, name: e.name, enabled: e.enabled, health: e.health.state, detail: e.health.detail,
    version: e.pinnedVersion ?? "—", models: e.models, runs30d: e.runs30d, failed30d: e.failed30d }))} />;
}
