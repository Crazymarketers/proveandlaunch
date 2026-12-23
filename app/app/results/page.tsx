/**
 * Page `/app/results` (Run). Permission checked on the server: `run.workspace` (via runPage: the owner of a business with
 * Run switched on; anyone else gets 403).
 */

import type { Metadata } from "next";
import { RunEmpty } from "@/components/business/RunEmpty";
import { getRunIntake } from "@/platform/identity/directory";
import { asOwner, runPage } from "../owner";

export const metadata: Metadata = { title: "Results" };

/** Run, before the first agent: the empty state, the result the business chose and one action. */
export default async function Page() {
  const actor = await runPage();
  const intake = await asOwner(actor, (q, t) => getRunIntake(q, t));
  return <RunEmpty eyebrow="Agents" title="Results" lede="The result you’re paying for, measured against where you started." empty="No results yet"
    body="Your agents measure a two-week baseline first. Progress against the agreed target, with the proof behind every result, shows here after that." action={{ href: "/app/agents", label: "See your agents" }} intake={intake} />;
}
