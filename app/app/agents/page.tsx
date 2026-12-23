/**
 * Page `/app/agents` (Run). Permission checked on the server: `run.workspace` (via runPage: the owner of a business with
 * Run switched on; anyone else gets 403).
 */

import type { Metadata } from "next";
import { RunEmpty } from "@/components/business/RunEmpty";
import { getRunIntake } from "@/platform/identity/directory";
import { asOwner, runPage } from "../owner";

export const metadata: Metadata = { title: "Agents" };

/** Run, before the first agent: the empty state, the result the business chose and one action. */
export default async function Page() {
  const actor = await runPage();
  const intake = await asOwner(actor, (q, t) => getRunIntake(q, t));
  return <RunEmpty eyebrow="Agents" title="Agents" lede="The agents working for your business and what each one handles." empty="No agents hired yet"
    body="Your specialist sets up your first agent with you. It will show here with its conversations, tasks and activity." action={{ href: "/app/specialist", label: "Meet your specialist" }} intake={intake} />;
}
