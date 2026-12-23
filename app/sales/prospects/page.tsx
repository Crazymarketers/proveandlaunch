/**
 * Page `/sales/prospects`. Permission checked on the server: `sales.workspace` (via salesOnly; others get a 403 and see the restricted state).
 */

import type { Metadata } from "next";
import * as S from "@/products/launch/sales";
import { ago } from "@/shared/format";
import { data, salesOnly } from "../page-guard";
import { SearchView } from "./SearchView";

export const metadata: Metadata = { title: "Find prospects" };

/**
 * Design: flow-sales-prospects (approved). Filters on the left, matches with the reason they fit on the right.
 * Saved searches sit under the filters; new matches from a scheduled refresh show there (and as a count in the menu).
 */
export default async function FindProspects({ searchParams }: { searchParams: Promise<{ saved?: string }> }) {
  const { saved: open } = await searchParams;
  const actor = await salesOnly();
  const lists = data(await S.lists(actor)).map((l) => ({ id: l.id, name: l.name }));
  const cost = data(await S.revealCost(actor));
  const saved = data(await S.signalSearches(actor)).map((s) => ({ id: s.id, name: s.name, why: s.why, cadence: s.cadence, paused: s.paused, pausedReason: s.pausedReason,
    failing: s.failing, newMatches: s.newMatches, matches: s.matches, lastRun: s.lastRunAt ? ago(s.lastRunAt) : null }));
  return <SearchView lists={lists} industries={[...S.INDUSTRIES]} sizes={[...S.SIZE_BANDS]} revealCredits={cost.credits} saved={saved} open={open ?? null} />;
}
