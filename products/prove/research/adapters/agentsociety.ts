/**
 * Market model, on the AgentSociety 2 service (engines/agentsociety, packages/agentsociety2 only). The run plan carries
 * each market's World Bank figures and the evidence ref to cite for them; the service seeds each market's agents from
 * them and simulates buying over the horizon.
 *
 * The engine can't invent a statistic: after the run the module (checks.ts traceMarket) replaces any figures with our
 * own from the cache, and a reason based on a figure stands only if it cites that market's own World Bank item.
 */
import type { EngineOptions, ResearchEngine } from "../contract";
import { httpEngine } from "./http";

/** The Market model on the AgentSociety 2 service. */
export function agentsocietyEngine(o: EngineOptions = {}): ResearchEngine {
  return httpEngine({ key: "agentsociety", modelType: "market", scenario: "market_entry", urlEnv: "RESEARCH_AGENTSOCIETY_URL" }, o);
}
