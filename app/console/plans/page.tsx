/**
 * Page `/console/plans`. Permission checked on the server: `plans.manage`.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { businesses, monthRange, priceBook } from "@/platform/admin/console";
import { monthLong } from "@/shared/format";
import { PlansView, type PlansProps } from "./PlansView";

export const metadata: Metadata = { title: "Plans & pricing" };

/** Design: flow-sa-08-plans */
export default async function Plans() {
  const actor = await requireActor("plans.manage");
  const props = await withPlatform({ userId: actor.userId }, async (q): Promise<PlansProps> => {
    const pb = await priceBook(q);
    const [lf, lt] = monthRange(1);
    const last = await businesses(q, { from: lf, to: lt });
    const now = await businesses(q);
    const d = new Date();
    const first = (m: number) => `1 ${monthLong(new Date(d.getFullYear(), d.getMonth() + m, 1))}`;
    return {
      version: pb.version, unit: pb.unit, lastMonthCredits: last.reduce((a, b) => a + b.used, 0),
      plans: pb.plans.map((p) => ({ ...p, count: now.filter((b) => b.planKey === p.key && !b.suspended).length })),
      ops: pb.ops, versions: pb.versions.map((v) => ({ version: v.version, note: v.note, live: v.live })),
      starts: [first(1), first(2), "Today"],
    };
  });
  return <PlansView {...props} />;
}
