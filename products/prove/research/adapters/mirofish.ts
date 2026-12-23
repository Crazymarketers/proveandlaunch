/**
 * Reaction model, on the MiroFish engine service (engines/mirofish, AGPL; its code never enters this app: we only talk
 * to it over HTTP). The service builds a graph from the announcement and seed documents, plays out rounds of people
 * reacting to each other, and returns the Reaction result. Real runs also need RESEARCH_REACTION_LIVE=true (engine.ts),
 * which stays off until the memory-graph service it uses has passed a terms and privacy review.
 */
import type { EngineOptions, ResearchEngine } from "../contract";
import { httpEngine } from "./http";

/** The Reaction model on the MiroFish engine service. */
export function mirofishEngine(o: EngineOptions = {}): ResearchEngine {
  return httpEngine({ key: "mirofish", modelType: "reaction", scenario: "reaction", urlEnv: "RESEARCH_MIROFISH_URL" }, o);
}
