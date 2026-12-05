/**
 * Page `/app/activity`. Permission checked on the server: `business.settings` (via ownerPage: a signed-in business member, then this permission; others see the "Only the owner" state).
 */

import type { Metadata } from "next";
import { activity } from "@/modules/business/overview";
import { OwnerOnly } from "@/components/business/OwnerOnly";
import { whenWithTime } from "@/shared/format";
import { asOwner, ownerPage } from "../owner";
import { ActivityView } from "./ActivityView";

export const metadata: Metadata = { title: "Activity" };

/** Design: flow-biz-12-activity. Only this business's entries, and never provider names (see overview.activity). */
export default async function Activity() {
  const actor = await ownerPage("business.settings");
  if (!actor) return <OwnerOnly />;
  const rows = await asOwner(actor, (q, t) => activity(q, t));
  return <ActivityView rows={rows.map((a) => ({ id: a.id, t: new Date(a.at).getTime(), when: whenWithTime(a.at), who: a.who, action: a.action, detail: a.detail }))} />;
}
