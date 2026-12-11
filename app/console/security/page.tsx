/**
 * Page `/console/security`. Permission checked on the server: `platform.console`.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { alerts, businesses } from "@/modules/admin/console";
import { when } from "@/shared/format";
import { staffDomain } from "@/modules/identity/first-admin";
import { SecurityView, type SecurityProps } from "./SecurityView";
import { myTwoStep } from "@/modules/identity/two-step";

export const metadata: Metadata = { title: "Security alerts" };

/** Design: flow-sa-17-platsecurity */
export default async function Security() {
  const actor = await requireActor("platform.console");
  const rows = await withPlatform({ userId: actor.userId }, async (q): Promise<SecurityProps["rows"]> => {
    const list = await alerts(q);
    const names = new Map((await businesses(q)).map((b) => [b.id, b.name]));
    return list.map((a) => ({ id: a.id, title: a.summary, kind: a.label, business: a.tenantId ? names.get(a.tenantId) ?? "A removed business" : "All businesses", who: a.who, when: when(a.at), severity: a.severity, status: a.status }));
  });
  const twoStep = await myTwoStep(actor).catch(() => null);
  return <SecurityView rows={rows} staffDomain={staffDomain()} twoStep={twoStep} />;
}
