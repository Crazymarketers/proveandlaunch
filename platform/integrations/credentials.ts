/**
 * Credential checks for the Hiring pack (H4), as the rest of the app sees them: our own words for each source, the
 * answer, and proof to keep. Never a provider key or name in what is returned (CLAUDE.md rule 4). A check served by the
 * demo source, or one that failed, is reported as such and never counts as checked (products/run/hiring/rules.ts).
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { invoke } from "./call";
import { ProviderError } from "./errors";
import { ProviderUnavailable } from "./contract";
import type { ExclusionMatch, PersonQuery, RegistryRecord } from "./ports/credentials";

/** How a check reached its answer: a live source, the demo source (nothing proven), or a failure. */
export type CheckSource = "live" | "demo" | "error";
/** The national registry's answer for one person. */
export type RegistryCheck = { source: CheckSource; label: string; records: RegistryRecord[]; retrievedAt: string };
/** One exclusion list's answer. */
export type ListCheck = { label: string; source: CheckSource; matches: ExclusionMatch[]; listDate: string | null; retrievedAt: string };
/** Every exclusion list's answer, and the combined status the hiring rules read. */
export type ExclusionCheck = { status: "clear" | "excluded" | "possible_match" | "demo" | "error"; lists: ListCheck[] };

/** The plain names businesses see for each source. Government lists, named so the proof is meaningful. */
export const SOURCE_LABELS = {
  registry: "National provider registry (NPI)",
  health: "Federal health program exclusion list",
  federal: "Federal debarment and exclusion list",
} as const;

const now = () => new Date().toISOString();
const LISTS: { key: string; label: string }[] = [
  { key: "OIGExclusions", label: SOURCE_LABELS.health },
  { key: "SAMExclusions", label: SOURCE_LABELS.federal },
];

/** Looks a clinician up in the national provider registry. */
export async function lookupRegistry(q: Queryable, who: PersonQuery): Promise<RegistryCheck> {
  try {
    const r = await invoke(q, "credentials", "lookupProvider", [who]);
    return { source: r.servedFrom === "mock" ? "demo" : "live", label: SOURCE_LABELS.registry, records: r.value, retrievedAt: now() };
  } catch (e) {
    if (e instanceof ProviderError || e instanceof ProviderUnavailable) return { source: "error", label: SOURCE_LABELS.registry, records: [], retrievedAt: now() };
    throw e;
  }
}

/**
 * Asks every exclusion list (not just the first that answers). Combined: any firm (NPI) match is excluded; any name-only
 * match needs a person; otherwise clear only when every list answered live; a demo or failed list means not checked.
 */
export async function checkExclusions(q: Queryable, who: PersonQuery): Promise<ExclusionCheck> {
  const lists: ListCheck[] = [];
  for (const l of LISTS) {
    try {
      const r = await invoke(q, "credentials", "checkExclusion", [who], { only: l.key });
      lists.push({ label: l.label, source: r.servedFrom === "mock" ? "demo" : "live", matches: r.value.matches, listDate: r.value.listDate, retrievedAt: now() });
    } catch (e) {
      if (!(e instanceof ProviderError) && !(e instanceof ProviderUnavailable)) throw e;
      lists.push({ label: l.label, source: "error", matches: [], listDate: null, retrievedAt: now() });
    }
  }
  const all = lists.flatMap((l) => l.matches);
  const status: ExclusionCheck["status"] = all.some((m) => m.matchedOn === "npi") ? "excluded"
    : all.length ? "possible_match"
    : lists.some((l) => l.source === "error") ? "error"
    : lists.some((l) => l.source === "demo") ? "demo" : "clear";
  return { status, lists };
}
