/**
 * Page `/app/team/[id]`. Permission checked on the server: `team.manage` (via ownerPage: a signed-in business member, then this permission; others see the "Only the owner" state).
 */

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { member, personWork } from "@/modules/business/overview";
import { OwnerOnly } from "@/components/business/OwnerOnly";
import { ago, initials } from "@/shared/format";
import { NO_PRODUCTS } from "@/modules/identity/entitlements";
import { sellsHere, servicesForRole, type Role } from "@/modules/identity/permissions";
import { SERVICES, SERVICE_INFO, SERVICE_NEEDS, hasService, type Service } from "@/modules/identity/services";
import { asOwner, ownerPage } from "../../owner";
import { MemberView } from "./MemberView";

export const metadata: Metadata = { title: "Team" };

/** Why a service is locked for this person: which roles include it (permissions.ts RULES), in plain words. */
const SERVICE_ROLES: Record<Service, string> = {
  sales: "Comes with the Sales, Sales manager and Co-admin · Sales roles. Change their role above to give it.",
  voice: "Comes with the Sales, Sales manager and Co-admin · Sales roles. Change their role above to give it.",
  sms: "Comes with the Sales role. Change their role above to give it.",
  research: "Comes with the Research, Co-admin · Research and Marketing roles. Change their role above to give it.",
  marketing: "Comes with the Marketing lead and Marketing member roles. Change their role above to give it.",
  agents: "Only owners use AI agents for now.",
};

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
  // What they did in the last 30 days, for the owner's own report (asked for 2026-12-20). Invites have done nothing yet.
  const work = m.kind === "user" ? await asOwner(actor, (q, t) => personWork(q, t, m.id, 30)) : null;
  // The services the owner can switch for this person: only those the business has and the role can use.
  // Every service the business has is listed, so the owner sees the whole menu (asked 2026-12-20: "you missed research
  // or marketing"). Those the role can't use show switched off and locked, with the role that gives them; the server
  // ignores them anyway (services never widen a role, the owner's choice the same day).
  const products = actor.products ?? NO_PRODUCTS;
  const offered = servicesForRole(m.roleKey as Role, products);
  const services = SERVICES.filter((s) => products[SERVICE_INFO[s].product]).map((s) => ({
    key: s, label: SERVICE_INFO[s].label, blurb: SERVICE_INFO[s].blurb, available: offered.includes(s), on: offered.includes(s) && hasService(m.services, s),
    needs: SERVICE_NEEDS[s] && offered.includes(SERVICE_NEEDS[s]!) ? SERVICE_INFO[SERVICE_NEEDS[s]!].label : null,
    roles: offered.includes(s) ? null : SERVICE_ROLES[s] }));
  return (
    <MemberView
      m={{ id: m.id, kind: m.kind, name: m.name, email: m.email, role: m.role, status: m.status, initials: initials(m.name),
        mfa: m.mfa === null ? "—" : m.mfa ? "On" : "Off", seen: m.seen ? ago(m.seen) : m.kind === "invite" ? "—" : "Not yet" }}
      isMe={m.id === actor.userId}
      others={m.others.filter((o) => o.id !== m.id)}
      services={services}
      work={work && { ...work, lastAt: work.lastAt ? ago(work.lastAt) : null }}
      sells={!!actor.products?.launch && sellsHere(m.roleKey)}
    />
  );
}
