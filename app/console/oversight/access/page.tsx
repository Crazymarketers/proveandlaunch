/**
 * Page `/console/oversight/access`. Permission checked on the server: `business.manage_all`.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { accessRequests, businesses } from "@/platform/admin/console";
import { AccessView } from "./AccessView";

export const metadata: Metadata = { title: "Support access" };

/** Design: flow-sa-16-access */
export default async function Access({ searchParams }: PageProps<"/console/oversight/access">) {
  const actor = await requireActor("business.manage_all");
  const sp = await searchParams;
  const d = await withPlatform({ userId: actor.userId }, async (q) => ({ list: await businesses(q), reqs: await accessRequests(q) }));
  const pick = typeof sp.business === "string" && d.list.some((b) => b.id === sp.business) ? sp.business : d.list[0]?.id ?? "";
  return <AccessView initial={pick} canSimulate={process.env.APP_ENV !== "production"}
    businesses={d.list.map((b) => ({ id: b.id, name: b.name, owner: b.owner }))}
    requests={d.reqs.map((r) => ({ id: r.id, business: r.business, line: `${r.reason} · asked by ${r.by}`, status: r.status }))} />;
}
