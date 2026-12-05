/**
 * Page `/console/audit`. Permission checked on the server: `audit.read_all`.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { auditCount, auditRows, businesses } from "@/modules/admin/console";
import { whenWithTime } from "@/shared/format";
import { AuditView, type AuditProps } from "./AuditView";

export const metadata: Metadata = { title: "Audit log" };

/** Design: flow-sa-21-plataudit. Shows the latest 500 entries; the export reads up to 10,000 on the server. */
export default async function Audit() {
  const actor = await requireActor("audit.read_all");
  const props = await withPlatform({ userId: actor.userId }, async (q): Promise<AuditProps> => {
    const rows = await auditRows(q, 500);
    const total = await auditCount(q);
    const orgs = (await businesses(q)).map((b) => ({ id: b.id, name: b.name })).sort((x, y) => x.name.localeCompare(y.name));
    return {
      total, orgs,
      rows: rows.map((r) => ({ id: r.id, at: new Date(r.at).toISOString(), w: whenWithTime(r.at), who: r.who, kind: r.kind, action: r.action, business: r.business,
        tenantId: r.tenantId, reason: r.reason, ip: r.ip, change: r.before === "—" && r.after === "—" ? "—" : `${r.before} → ${r.after}` })),
    };
  });
  return <AuditView {...props} />;
}
