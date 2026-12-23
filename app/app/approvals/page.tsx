/**
 * Page `/app/approvals` (Run). Permission checked on the server: `run.workspace` (via runPage: the owner of a business with
 * Run switched on; anyone else gets 403).
 */

import type { Metadata } from "next";
import { RunEmpty } from "@/components/business/RunEmpty";
import { getRunIntake } from "@/platform/identity/directory";
import { asOwner, runPage } from "../owner";

export const metadata: Metadata = { title: "Approvals" };

/** Run, before the first agent: the empty state, the result the business chose and one action. */
export default async function Page() {
  const actor = await runPage();
  const intake = await asOwner(actor, (q, t) => getRunIntake(q, t));
  return <RunEmpty eyebrow="Agents" title="Approvals" lede="Anything an agent wants to do that needs your yes first." empty="Nothing is waiting for you"
    body="When an agent drafts a message or an action that needs your approval, it lands here. You approve, edit or decline it." action={{ href: "/app/today", label: "Back to Today" }} intake={intake} />;
}
