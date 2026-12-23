/**
 * Page `/console/releases`. Permission checked on the server: `business.manage_all`.
 *
 * The super admin's two switches (owner, 22 Dec 2026, decision 0007): release a part of the platform to everyone when
 * it is ready, and switch parts off for one business. A reseller passes on only what it has, so switching a part off
 * for a reseller reaches its customers too. The error state is the console's own error boundary.
 */

import type { Metadata } from "next";
import { businessParts, releases } from "@/platform/identity";
import { resellersConsole } from "@/platform/billing";
import { requireActor } from "@/shared/security/request-context";
import { ReleasesView } from "./ReleasesView";

export const metadata: Metadata = { title: "Releases & switches" };

export default async function ConsoleReleases() {
  const actor = await requireActor("business.manage_all");
  const [parts, rows, r] = [await releases(actor), await businessParts(actor), await resellersConsole(actor)];
  const names = new Map(r.resellers.map((x) => [x.tenantId, x.name]));
  const under = new Map(r.customers.map((c) => [c.tenantId, names.get(c.resellerTenantId) ?? "a reseller"]));
  return <ReleasesView parts={parts} rows={rows.map((x) => ({ ...x, reseller: names.has(x.tenantId), under: under.get(x.tenantId) ?? null }))} />;
}
