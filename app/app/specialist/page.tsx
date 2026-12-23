/**
 * Page `/app/specialist` (Run). Permission checked on the server: `run.workspace` (via runPage: the owner of a business with
 * Run switched on; anyone else gets 403).
 */

import type { Metadata } from "next";
import { RunEmpty } from "@/components/business/RunEmpty";
import { getRunIntake } from "@/platform/identity/directory";
import { asOwner, runPage } from "../owner";

export const metadata: Metadata = { title: "Specialist" };

/** Run, before the first agent: the empty state, the result the business chose and one action. */
export default async function Page() {
  const actor = await runPage();
  const intake = await asOwner(actor, (q, t) => getRunIntake(q, t));
  return <RunEmpty eyebrow="Agents" title="Your specialist" lede="The named person behind your agents." empty="Your specialist is being assigned"
    body="You’ll see their name here, message them, and get a weekly scorecard of what your agents delivered." action={{ href: "/app/today", label: "Back to Today" }} intake={intake} />;
}
