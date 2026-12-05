/**
 * Page `/console/revenue`. Permission checked on the server: `platform.console`.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { billingSide, businesses, costByProvider, monthRange, priceBook, totals } from "@/modules/admin/console";
import { dayMonth, monthLong } from "@/shared/format";
import { RevenueView, type Period } from "./RevenueView";

export const metadata: Metadata = { title: "Revenue & margin" };

/** Design: flow-sa-03-revenue */
export default async function Revenue() {
  const actor = await requireActor("platform.console");
  const periods = await withPlatform({ userId: actor.userId }, async (q) => {
    const pb = await priceBook(q);
    const [m0a, m0b] = monthRange(0), [m1a, m1b] = monthRange(1), [qa] = monthRange(3), [, qb] = monthRange(1);
    const ranges: [string, Date, Date][] = [[monthLong(m0a), m0a, m0b], [monthLong(m1a), m1a, m1b], ["Last 3 months", qa, qb]];
    const out: Period[] = [];
    for (const [label, from, to] of ranges) {
      const list = await businesses(q, { from, to });
      const t = totals(list, pb.unit);
      const prov = await costByProvider(q, from, to);
      const bill = await billingSide(q, from, to, pb.unit);
      out.push({
        label, unit: pb.unit, totals: t, paying: list.filter((b) => b.revenue).length,
        rows: list.map((b) => ({ id: b.id, name: b.name, plan: b.plan, fee: b.used ? b.fee : 0, used: b.used, revenue: b.revenue, cost: b.cost, kept: b.kept, margin: b.margin })),
        providers: prov.map((p) => ({ name: p.name, cost: p.cost })),
        pillars: ["Sales data", "Voice", "AI"].map((pl) => ({ pillar: pl, cost: prov.filter((p) => p.pillar === pl).reduce((a, p) => a + p.cost, 0) })),
        usage: bill.usage.map((u) => ({ op: u.op, label: u.label, units: u.units, unitName: u.unitName, credits: u.credits, value: u.value })),
        collected: bill.collected,
        problems: bill.problems.map((x) => ({ id: x.tenantId, name: x.name, state: x.state === "read_only" ? "Read-only" : "In grace",
          detail: x.state === "read_only" ? x.graceEndsAt ? `since ${dayMonth(x.graceEndsAt)}` : "Stripe stopped retrying" : `read-only from ${dayMonth(x.graceEndsAt!)}`, amount: x.amount })),
      });
    }
    return out;
  });
  return <RevenueView periods={periods} />;
}
