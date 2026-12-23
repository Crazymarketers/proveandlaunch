/**
 * Page `/console/health/[id]`. Permission checked on the server: `platform.console`.
 */

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { businesses, incidentById, partners } from "@/platform/admin/console";
import { num, time, whenWithTime } from "@/shared/format";
import { IncidentView, type IncidentProps } from "./IncidentView";

export const metadata: Metadata = { title: "Incident" };

const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

/** Design: flow-sa-20-incident */
export default async function IncidentPage({ params }: PageProps<"/console/health/[id]">) {
  const { id } = await params;
  const actor = await requireActor("platform.console");
  const props = await withPlatform({ userId: actor.userId }, async (q): Promise<IncidentProps | null> => {
    const inc = await incidentById(q, id);
    if (!inc) return null;
    const list = await businesses(q);
    const names = new Map(list.map((b) => [b.id, b.name]));
    // The affected provider is the platform provider in trouble now; its backup takes the work.
    const trouble = (await partners(q, list)).find((p) => p.keyType === "Platform key" && (p.status === "Slow" || p.status === "Errors"));
    const resolved = inc.status === "resolved";
    const waiting = inc.affected.reduce((a, x) => a + x.waiting, 0);
    return {
      id: inc.id, title: inc.title, summary: inc.summary, started: whenWithTime(inc.startedAt), notify: inc.notify,
      status: cap(inc.status === "identified" ? "investigating" : inc.status),
      kpis: [
        ["Lookups waiting", resolved ? "0" : num(waiting), resolved ? "all done" : `across ${inc.affected.length} ${inc.affected.length === 1 ? "business" : "businesses"}`],
        ["Businesses affected", resolved ? "0" : String(inc.affected.length), `of ${list.length}`],
        ["Backup", resolved || !trouble || trouble.backup === "None" ? "Off" : trouble.backup, resolved ? `${trouble?.name ?? "The provider"} is back` : trouble && trouble.backup !== "None" ? "taking new lookups" : "no backup set"],
        ["Extra cost", "—", "counted at month end"],
      ],
      updates: inc.updates.slice().reverse().map((u) => ({ w: time(u.at), t: u.body })),
      affected: inc.affected.map((a) => ({ id: a.tenantId, name: names.get(a.tenantId) ?? "A removed business", known: names.has(a.tenantId), note: resolved ? "Recovered" : `${num(a.waiting)} waiting` })),
    };
  });
  if (!props) notFound();
  return <IncidentView {...props} />;
}
