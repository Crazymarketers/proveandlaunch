/**
 * Page `/app/team/[id]`. Permission checked on the server: `team.manage` (via ownerPage: a signed-in business member, then this permission; others see the "Only the owner" state).
 */

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { member } from "@/modules/business/overview";
import { OwnerOnly } from "@/components/business/OwnerOnly";
import { ago, initials } from "@/shared/format";
import { NO_PRODUCTS } from "@/modules/identity/entitlements";
import { servicesForRole, type Role } from "@/modules/identity/permissions";
import { SERVICE_INFO, SERVICE_NEEDS, hasService } from "@/modules/identity/services";
import { asOwner, ownerPage } from "../../owner";
import { MemberView } from "./MemberView";

export const metadata: Metadata = { title: "Team" };

/**
 * Design: flow-biz-06-member. "Their accounts" fills in when the sales module arrives (Phase 3). "Services" (added
 * 2026-12-20) lets the owner choose what this person may use; it reuses the page's panel and list styles.
 */
export default async function Member({ params }: PageProps<"/app/team/[id]">) {
  const { id } = await params;
  const actor = await ownerPage("team.manage");
  if (!actor) return <OwnerOnly />;
  const m = await asOwner(actor, (q, t) => member(q, t, id));
  if (!m) notFound();
  // The services the owner can switch for this person: only those the business has and the role can use.
  const offered = servicesForRole(m.roleKey as Role, actor.products ?? NO_PRODUCTS);
  const services = offered.map((s) => ({ key: s, label: SERVICE_INFO[s].label, blurb: SERVICE_INFO[s].blurb, on: hasService(m.services, s),
    needs: SERVICE_NEEDS[s] && offered.includes(SERVICE_NEEDS[s]!) ? SERVICE_INFO[SERVICE_NEEDS[s]!].label : null }));
  return (
    <MemberView
      m={{ id: m.id, kind: m.kind, name: m.name, email: m.email, role: m.role, status: m.status, initials: initials(m.name),
        mfa: m.mfa === null ? "—" : m.mfa ? "On" : "Off", seen: m.seen ? ago(m.seen) : m.kind === "invite" ? "—" : "Not yet" }}
      isMe={m.id === actor.userId}
      others={m.others.filter((o) => o.id !== m.id)}
      services={services}
    />
  );
}
