/**
 * Page `/app/today` (Run). Permission checked on the server: `run.workspace` (via runPage: the owner of a business with
 * Run switched on; anyone else gets 403).
 */

import type { Metadata } from "next";
import { RunEmpty } from "@/components/business/RunEmpty";
import { getRunIntake } from "@/platform/identity/directory";
import { asOwner, runPage } from "../owner";

export const metadata: Metadata = { title: "Today" };

/** Run, before the first agent: the empty state, the result the business chose and one action. */
export default async function Page() {
  const actor = await runPage();
  const intake = await asOwner(actor, (q, t) => getRunIntake(q, t));
  return <RunEmpty eyebrow="Agents" title="Today" lede="What your agents did and anything that needs you." empty="Your agents haven’t started yet"
    body="Once your specialist sets up your first agent, its calls, bookings and anything waiting for you show here each morning." action={{ href: "/app/approvals", label: "Check approvals" }} intake={intake} />;
}
