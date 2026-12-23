/**
 * Page `/console/integrations/keys`. Design: flow-sa-12-keys. Keys are only ever shown masked; the full value lives in the vault.
 * Permission checked on the server: `integrations.manage`.
 */
import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { deliveries, partners } from "@/platform/admin/console";
import { when } from "@/shared/format";
import { KeysView, type KeysProps } from "./KeysView";

export const metadata: Metadata = { title: "Keys & webhooks" };

export default async function Keys() {
  const actor = await requireActor("integrations.manage");
  const props = await withPlatform({ userId: actor.userId }, async (q): Promise<KeysProps> => {
    const pts = await partners(q);
    const hooks = await deliveries(q);
    return {
      keys: pts.filter((p) => p.keyType === "Platform key").map((p) => ({ key: p.key, name: p.name, mask: p.mask, rotates: p.rotatedRecently ? "Rotated just now" : p.rotates, revoked: p.revoked, backup: p.backup })),
      hooks: hooks.map((h) => ({ id: h.id, event: h.event, target: h.target, problem: h.error, when: when(h.at), delivered: h.delivered })),
      signIns: pts.filter((p) => p.keyType === "Customer sign-in").map((p) => ({ name: p.name, count: p.businesses.length,
        sees: p.key === "RingCentral" ? "Calls made through the platform" : "Campaigns and results they choose to share" })),
    };
  });
  return <KeysView {...props} />;
}
