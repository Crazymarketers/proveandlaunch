/**
 * Page `/app/team`. Permission checked on the server: `team.manage` (via ownerPage: a signed-in business member, then this permission; others see the "Only the owner" state).
 */

import type { Metadata } from "next";
import { team } from "@/platform/business/overview";
import { OwnerOnly } from "@/components/business/OwnerOnly";
import { ago } from "@/shared/format";
import { asOwner, ownerPage } from "../owner";
import { TeamView } from "./TeamView";

export const metadata: Metadata = { title: "Team" };

/** Design: flow-biz-05-team */
export default async function Team({ searchParams }: PageProps<"/app/team">) {
  const actor = await ownerPage("team.manage");
  if (!actor) return <OwnerOnly />;
  const t = await asOwner(actor, (q, id) => team(q, id));
  const sp = await searchParams;
  return (
    <TeamView
      seats={t.seats} used={t.used} openInvite={sp.invite === "1"}
      rows={t.rows.map((r) => ({ id: r.id, kind: r.kind, name: r.name, email: r.email, role: r.role, mfa: r.mfa === null ? "—" : r.mfa ? "On" : "Off",
        seen: r.seen ? ago(r.seen) : "—", status: r.status }))}
    />
  );
}
