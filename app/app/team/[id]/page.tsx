/**
 * Page `/app/team/[id]`. Permission checked on the server: `team.manage` (via ownerPage: a signed-in business member, then this permission; others see the "Only the owner" state).
 */

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { member } from "@/modules/business/overview";
import { OwnerOnly } from "@/components/business/OwnerOnly";
import { ago, initials } from "@/shared/format";
import { asOwner, ownerPage } from "../../owner";
import { MemberView } from "./MemberView";

export const metadata: Metadata = { title: "Team" };

/** Design: flow-biz-06-member. "Their accounts" fills in when the sales module arrives (Phase 3). */
export default async function Member({ params }: PageProps<"/app/team/[id]">) {
  const { id } = await params;
  const actor = await ownerPage("team.manage");
  if (!actor) return <OwnerOnly />;
  const m = await asOwner(actor, (q, t) => member(q, t, id));
  if (!m) notFound();
  return (
    <MemberView
      m={{ id: m.id, kind: m.kind, name: m.name, email: m.email, role: m.role, status: m.status, initials: initials(m.name),
        mfa: m.mfa === null ? "—" : m.mfa ? "On" : "Off", seen: m.seen ? ago(m.seen) : m.kind === "invite" ? "—" : "Not yet" }}
      isMe={m.id === actor.userId}
      others={m.others.filter((o) => o.id !== m.id)}
    />
  );
}
