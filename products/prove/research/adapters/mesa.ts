/**
 * Market model on the Mesa engine service (engines/mesa; Mesa is Apache-2.0, pinned from PyPI). Same run plan and result
 * as the AgentSociety adapter: participants' views come from the research AI model, adoption over the horizon from a
 * seeded agent-based model, so the numbers reproduce and every assumption comes back with the run. A secondary Market
 * engine: chosen with RESEARCH_ENGINE_MARKET=mesa (engine.ts), never shown to a business.
 */
import type { EngineOptions, ResearchEngine } from "../contract";
import { httpEngine } from "./http";

/** The Market model on the Mesa service. */
export function mesaEngine(o: EngineOptions = {}): ResearchEngine {
  return httpEngine({ key: "mesa", modelType: "market", scenario: "market_entry", urlEnv: "RESEARCH_MESA_URL" }, o);
}
