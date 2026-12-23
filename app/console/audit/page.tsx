/**
 * Page `/console/audit`. Permission checked on the server: `audit.read_all`.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { auditCount, auditPage, businesses } from "@/platform/admin/console";
import { readAuditParams } from "@/platform/admin/audit-filter";
import { whenWithTime } from "@/shared/format";
import { AuditView, type AuditProps } from "./AuditView";

export const metadata: Metadata = { title: "Audit log" };

/**
 * Design: flow-sa-21-plataudit. Ten entries a page, newest first (2026-12-08). The filters and the page number live in
 * the address (`?q=&kind=&org=&period=&from=&to=&tz=&page=`), are checked here, and are applied in the database, so
 * the browser never holds more than one page. The export reads up to 10,000 matching entries on the server.
 */
export default async function Audit({ searchParams }: PageProps<"/console/audit">) {
  const actor = await requireActor("audit.read_all");
  const { filter, page } = readAuditParams(await searchParams);
  const props = await withPlatform({ userId: actor.userId }, async (q): Promise<AuditProps> => {
    const res = await auditPage(q, { filter, page });
    const all = await auditCount(q);
    const orgs = (await businesses(q)).map((b) => ({ id: b.id, name: b.name })).sort((x, y) => x.name.localeCompare(y.name));
    return {
      all, total: res.total, page: res.page, pages: res.pages, filter, orgs,
      rows: res.rows.map((r) => ({ id: r.id, at: new Date(r.at).toISOString(), w: whenWithTime(r.at), who: r.who, kind: r.kind, action: r.action, business: r.business,
        tenantId: r.tenantId, reason: r.reason, ip: r.ip, change: r.before === "—" && r.after === "—" ? "—" : `${r.before} → ${r.after}` })),
    };
  });
  return <AuditView {...props} />;
}
