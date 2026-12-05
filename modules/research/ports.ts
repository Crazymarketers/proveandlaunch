import "server-only";
import type { Actor } from "@/modules/identity/permissions";
import type { Queryable } from "@/shared/db/client";
import * as Marketing from "@/modules/marketing";
import { DEFAULT_MAX_ROUNDS } from "./outcome-target";

/**
 * Where desired outcomes and persona chat meet other modules' rules. Run credits come from the shared research layer
 * (variantRunCredits / queueVariantRun in ./index), the budget gate from the Marketing department.
 *
 * Still a stand-in: the plan's limit on desired-outcome rounds (no plan setting exists yet, so every plan gets 3).
 */

/** Credits for one persona-chat question: one per persona asked. Held when asked, refunded if it can't be answered. */
export function estimateChatCredits(personas: number): number {
  return Math.max(1, personas);
}

/** Desired-outcome rounds the business's plan allows. Stand-in until plans carry this setting. */
export async function planRoundLimit(q: Queryable, tenantId: string): Promise<number> {
  void q; void tenantId;
  return DEFAULT_MAX_ROUNDS;
}

/** The Marketing department's budget gate: "needs_approval" when the round would take the department over budget. */
export async function checkRunBudget(q: Queryable, actor: Actor, credits: number): Promise<"ok" | "needs_approval"> {
  return (await Marketing.checkRunBudget(q, actor, credits)).ok ? "ok" : "needs_approval";
}

/** Our engines' internal names, so text from an engine can never show one to a business. */
const ENGINE_NAMES = /\b(tiny\s*troupe|concordia|miro\s*fish|agent\s*society2?|agentsociety2?|mock engine|test engine)\b/gi;
/** Replaces engine names in text with "the simulation", so a business never sees which engine ran. */
export const scrubEngineNames = (s: string) => s.replace(ENGINE_NAMES, "the simulation");
