/**
 * Page `/app/research/consent`. Permission checked on the server: `research.workspace` (via ownerPage: a signed-in business member, then this permission; others see the "Only the owner" state).
 */

import type { Metadata } from "next";
import { ConsentScreen } from "@/components/research/ConsentScreen";
import { ownerPage } from "../../owner";
import { safeNext } from "./next";

export const metadata: Metadata = { title: "AI simulation disclaimer" };

/**
 * First-run consent for owners. Research screens send people here (with ?next=) when the research module refuses with
 * field "consent": before their first experiment, and again after the disclaimer's version changes.
 * Marketing roles use /marketing/consent.
 */
export default async function Page({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const next = safeNext((await searchParams).next, "/app");
  return <ConsentScreen actor={await ownerPage("research.workspace")} next={next} self="/app/research/consent" />;
}
