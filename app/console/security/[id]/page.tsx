/**
 * Page `/console/security/[id]`. Permission checked on the server: `platform.console`.
 */

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { alerts, businesses } from "@/platform/admin/console";
import { when } from "@/shared/format";
import { AlertView, type AlertProps } from "./AlertView";

export const metadata: Metadata = { title: "Security alert" };

/** Design: flow-sa-18-securityalert */
export default async function AlertPage({ params }: PageProps<"/console/security/[id]">) {
  const { id } = await params;
  const actor = await requireActor("platform.console");
  const props = await withPlatform({ userId: actor.userId }, async (q): Promise<AlertProps | null> => {
    const a = (await alerts(q)).find((x) => x.id === id);
    if (!a) return null;
    const biz = a.tenantId ? (await businesses(q)).find((b) => b.id === a.tenantId) : undefined;
    const org = biz?.name ?? (a.tenantId ? "A removed business" : "All businesses");
    return {
      a: { id: a.id, title: a.summary, kind: a.label, when: when(a.at), status: a.status, who: a.who, signedOut: a.signedOut, canSignOut: !!a.userId },
      org, tenantId: biz?.id ?? null,
      timeline: (a.timeline as [string, string][]).map(([w, t]) => ({ w, t })),
      details: [["Severity", a.severity], ["Person", a.who], ["Business", org], ["Network address", a.ip], ["Where", a.location], ["Seen", when(a.at)]],
    };
  });
  if (!props) notFound();
  return <AlertView {...props} />;
}
