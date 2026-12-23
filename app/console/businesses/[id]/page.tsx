/**
 * Page `/console/businesses/[id]`. Permission checked on the server: `business.manage_all`.
 */

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { businessDetail, businesses, monthRange, priceBook } from "@/platform/admin/console";
import { CAPABILITIES, LABELS } from "@/platform/integrations/routing";
import * as I from "@/platform/integrations";
import { ago, money, monthLong, num, when } from "@/shared/format";
import { BusinessView, type DetailProps } from "./BusinessView";

import { RUN_INDUSTRIES } from "@/platform/identity/run-intake";

export const metadata: Metadata = { title: "Business" };

/** Design: flow-sa-05-customer */
export default async function Business({ params }: PageProps<"/console/businesses/[id]">) {
  const { id } = await params;
  const actor = await requireActor("business.manage_all");
  const props = await withPlatform({ userId: actor.userId }, async (q): Promise<DetailProps | null> => {
    const d = await businessDetail(q, id);
    if (!d) return null;
    const pb = await priceBook(q);
    const all = await businesses(q);
    const b = d.biz;
    const [m0] = monthRange(0);
    const mx = Math.max(1, ...d.usage.map((u) => u.credits));
    return {
      b: {
        id: b.id, name: b.name, city: b.city, plan: b.plan, planKey: b.planKey, owner: b.owner, ownerId: b.ownerId, initials: b.initials, status: b.status,
        suspended: b.suspended && !b.deleting, deleting: b.deleting, users: b.users, seats: b.seats, balance: b.balance, products: b.products, fee: b.fee,
      },
      month: monthLong(m0),
      kpis: [
        ["Credits", num(b.balance), b.balance < 1000 ? "running low" : "in the wallet"],
        [`Used in ${monthLong(m0)}`, num(b.used), "credits"],
        ["Seats", `${b.users} / ${b.seats}`, b.users > b.seats ? "over the limit" : "in use"],
        ["Revenue", b.revenue ? money(b.revenue) : "—", b.revenue ? `${b.margin}% margin` : "none yet"],
      ],
      health: [
        ["Last activity", b.suspended ? "Stopped" : b.status === "Invited" ? "Waiting for the owner" : lastSeen(d.people), b.suspended ? "st off" : b.status === "Invited" ? "st warn" : "st ok"],
        ["Credits", b.balance < 1000 ? "Low" : "Healthy", b.balance < 1000 ? "st warn" : "st ok"],
        ["Failed jobs", String(d.failedJobs), d.failedJobs ? "st warn" : "st ok"],
        ["Security alerts", String(d.openAlerts), d.openAlerts ? "st bad" : "st ok"],
        ["Payments", b.suspended ? "On hold" : "Up to date", b.suspended ? "st bad" : "st ok"],
      ],
      money: [
        ["Plan fee", b.revenue ? money(b.fee) : "—"], [`Credits used at $${pb.unit.toFixed(2)}`, money(b.used * pb.unit)],
        ["Partner cost", "−" + money(b.cost)], ["Kept", money(b.kept)], ["Renews", b.renews],
      ],
      plans: pb.plans.map((p) => ({ key: p.key, name: p.name, fee: p.fee, seats: p.seats, credits: p.credits })),
      usage: d.usage.map((u) => ({ label: u.label, value: num(u.credits), w: Math.round((u.credits / mx) * 100) })),
      route: CAPABILITIES.map((c) => ({ label: LABELS[c][0], value: b.route[c] })),
      people: d.people.map((p) => ({ id: p.id, name: p.name, role: p.role, seen: p.lastSeen ? ago(p.lastSeen) : "—", mfa: p.status === "Invited" ? "—" : p.mfa ? "On" : "Off", status: p.status })),
      activity: d.activity.map((a) => ({ id: a.id, when: when(a.at), who: a.who, what: a.action, why: a.reason })),
      options: all.map((x) => ({ id: x.id, name: x.name })),
      sequencers: await I.outreach.sequencersForBusiness(q, b.id),
      requests: d.productRequests.map((r) => ({ id: r.id, product: r.product, when: ago(r.requestedAt) })),
      runIntake: d.runIntake,
      brand: { appName: d.brand.appName, logo: d.brand.logo, brandColour: d.brand.brandColour, accentColour: d.brand.accentColour,
        customDomain: d.brand.customDomain, domainStatus: d.brand.domainStatus, poweredBy: d.brand.poweredByOverride === null ? "default" : d.brand.poweredByOverride ? "show" : "hide" },
      industries: RUN_INDUSTRIES.map((x) => ({ industry: x.industry, results: [...x.results] })),
    };
  });
  if (!props) notFound();
  return <BusinessView {...props} />;
}

function lastSeen(people: { lastSeen: Date | null }[]) {
  const t = people.reduce((m, p) => Math.max(m, p.lastSeen ? new Date(p.lastSeen).getTime() : 0), 0);
  return t ? ago(new Date(t)) : "No sign-in yet";
}
