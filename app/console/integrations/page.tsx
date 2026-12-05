import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { deliveries, partners } from "@/modules/admin/console";
import { when } from "@/shared/format";
import { can } from "@/modules/identity/permissions";
import { engines } from "@/modules/research/console";
import { IntegrationsView, type IntegrationsProps } from "./IntegrationsView";

export const metadata: Metadata = { title: "Integrations" };

/** Design: flow-sa-10-platintegrations */
export default async function Integrations() {
  const actor = await requireActor("integrations.manage");
  const props = await withPlatform({ userId: actor.userId }, async (q): Promise<IntegrationsProps> => {
    const pts = await partners(q);
    const hooks = await deliveries(q);
    return {
      partners: pts.map((p) => ({ key: p.key, name: p.name, usedFor: p.usedFor, status: p.status, balance: p.health.balance.label, sync: p.paused ? "Paused" : p.health.lastSync,
        errors: p.health.errors24h, cost: p.cost, mask: p.revoked ? "Revoked" : p.mask })),
      hooks: hooks.map((h) => ({ id: h.id, title: `${h.event} to ${h.target}`, line: `${h.error} · ${when(h.at)}`, delivered: h.delivered })),
    };
  });
  // The simulation engines, from the research module's own console read (health is a live check of each service).
  // Shown here for one view of every connection; they are switched on, off and rolled back in Research engines.
  const eng = can(actor, "platform.research") ? await engines(actor) : null;
  return <IntegrationsView {...props} engines={eng && eng.map((e) => ({ key: e.key, name: e.name, enabled: e.enabled, health: e.health.state, detail: e.health.detail,
    version: e.pinnedVersion ?? "—", models: e.models, runs30d: e.runs30d, failed30d: e.failed30d }))} />;
}
