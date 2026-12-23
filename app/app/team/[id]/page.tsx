/**
 * Page `/app/team/[id]`. Permission checked on the server: `team.manage` (via ownerPage: a signed-in business member, then this permission; others see the "Only the owner" state).
 */

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { member, personWork } from "@/platform/business/overview";
import { OwnerOnly } from "@/components/business/OwnerOnly";
import { ago, initials } from "@/shared/format";
import { NO_PRODUCTS } from "@/platform/identity/entitlements";
import { DEPARTMENT_ROLES, departmentFor, sells, servicesForJobs } from "@/platform/identity/jobs";
import { PART_KEYS, partInfo, tidyPartsOff } from "@/platform/identity/parts";
import { partsForRole, roleLabel, type Role } from "@/platform/identity/permissions";
import { SERVICES, SERVICE_INFO, SERVICE_NEEDS, hasService } from "@/platform/identity/services";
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
  // What they did in the last 30 days, for the owner's own report (asked for 2026-12-20). Invites have done nothing yet.
  const work = m.kind === "user" ? await asOwner(actor, (q, t) => personWork(q, t, m.id, 30)) : null;
  // Every service the business has, on or off (asked 2026-12-20: "you missed research or marketing"). Since 22 Dec 2026
  // switching one on that their main role lacks gives them that department's job as well (platform/identity/jobs.ts), so
  // one person can do several. Only AI agents stay with owners; the server refuses it too.
  const products = actor.products ?? NO_PRODUCTS;
  const main = m.roleKey as Role;
  const offered = servicesForJobs(m.jobs, products), mainGives = servicesForJobs([main], products);
  // Parts of a service switched on just now show at once, so they are worked out for every job it could bring. Each part
  // says which jobs use it: Developers, say, shows only once someone's job includes running marketing.
  const partJobs = [...new Set<Role>([main, ...Object.values(DEPARTMENT_ROLES).flat()])]
    .map((role) => ({ role, keys: new Set(partsForRole(role, products, actor.partsOff)) }));
  const partKeys = PART_KEYS.filter((k) => partJobs.some((j) => j.keys.has(k)));
  const services = SERVICES.filter((s) => products[SERVICE_INFO[s].product]).map((s) => ({
    key: s, label: SERVICE_INFO[s].label, blurb: SERVICE_INFO[s].blurb, available: s !== "agents", on: offered.includes(s) && hasService(m.services, s),
    needs: SERVICE_NEEDS[s] ? SERVICE_INFO[SERVICE_NEEDS[s]!].label : null,
    // A department their main role isn't in: the owner also chooses the level (their own work, or running the department).
    levels: s !== "sales" && s !== "research" && s !== "marketing" || mainGives.includes(s) ? [] : DEPARTMENT_ROLES[s].map((r) => ({ key: r, label: roleLabel(r) })),
    level: m.jobs.slice(1).find((r) => departmentFor(r) === s) ?? null,
    // Single parts inside the service (decision 0007): only what this business has switched on and the role can use.
    parts: partKeys.filter((k) => partInfo(k).person!.service === s).map((k) => ({ key: k, label: partInfo(k).label, blurb: partInfo(k).blurb,
      jobs: partJobs.filter((j) => j.keys.has(k)).map((j) => j.role) })) }));
  return (
    <MemberView
      m={{ id: m.id, roleKey: m.roleKey, kind: m.kind, name: m.name, email: m.email, role: m.jobs.map(roleLabel).join(" + "), mainRole: m.role, status: m.status, initials: initials(m.name),
        mfa: m.mfa === null ? "—" : m.mfa ? "On" : "Off", seen: m.seen ? ago(m.seen) : m.kind === "invite" ? "—" : "Not yet" }}
      isMe={m.id === actor.userId}
      others={m.others.filter((o) => o.id !== m.id)}
      services={services}
      partsOff={tidyPartsOff(m.partsOff).filter((k) => partKeys.includes(k))}
      work={work && { ...work, lastAt: work.lastAt ? ago(work.lastAt) : null }}
      sells={!!actor.products?.launch && sells({ role: main, jobs: m.jobs })}
    />
  );
}
