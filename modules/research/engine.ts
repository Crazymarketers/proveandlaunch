import { MODEL_TYPES, type ModelType } from "./types";
import type { EngineFactory, ResearchEngine } from "./contract";
import { mockEngine } from "./adapters/mock";
import { tinytroupeEngine } from "./adapters/tinytroupe";
import { concordiaEngine, concordiaConfigured } from "./adapters/concordia";
import { mirofishEngine } from "./adapters/mirofish";
import { agentsocietyEngine } from "./adapters/agentsociety";
import { engineUrlOk } from "./adapters/http";

/** Picks the engine adapter for each research model. Server-side only: which engine ran is never shown to a business. */

/**
 * Every adapter, by key. tests/research/engine-contract.test.ts runs each of these through a full experiment for every
 * model it supports and checks the result is a valid ResearchResult, so a new adapter is covered the moment it is added.
 */
export const ENGINE_FACTORIES: Record<string, EngineFactory> = {
  mock: (o) => mockEngine(o),
  concordia: (o) => concordiaEngine(o),
  tinytroupe: (o) => tinytroupeEngine(o),
  mirofish: (o) => mirofishEngine(o),
  agentsociety: (o) => agentsocietyEngine(o),
};

/** Reaction and Market: their engine service, once configured. */
const SERVICES: Partial<Record<ModelType, { key: string; urlEnv: string; liveEnv?: string }>> = {
  reaction: { key: "mirofish", urlEnv: "RESEARCH_MIROFISH_URL", liveEnv: "RESEARCH_REACTION_LIVE" },
  market: { key: "agentsociety", urlEnv: "RESEARCH_AGENTSOCIETY_URL" },
};

/** The TinyTroupe service is configured: its URL and the shared service token (32+ characters). */
export function tinytroupeConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return !!env.RESEARCH_TINYTROUPE_URL && !!env.ENGINE_SERVICE_TOKEN && env.ENGINE_SERVICE_TOKEN.length >= 32;
}

/**
 * Which engine runs each research model. A model moves to its engine only once that engine's service is configured
 * (URL and token in the environment); until then it stays on the demo engine. Read at call time, so config changes
 * need no code change.
 */
export function routeFor(modelType: ModelType, env: Record<string, string | undefined> = process.env): string {
  if (modelType === "idea_test" && concordiaConfigured(env)) return "concordia";
  if (modelType === "ad_test" && tinytroupeConfigured(env)) return "tinytroupe";
  // Reaction and Market need their service URL and a service token of 32+ characters; Reaction also needs
  // RESEARCH_REACTION_LIVE exactly "true" (off until the MiroFish engine's memory graph is in place).
  const s = SERVICES[modelType];
  if (!s) return "mock";
  const configured = engineUrlOk(env[s.urlEnv] ?? "") && (env.ENGINE_SERVICE_TOKEN ?? "").length >= 32;
  return configured && (!s.liveEnv || env[s.liveEnv] === "true") ? s.key : "mock";
}

/** Which engine key runs a model right now (server and super admin only). */
export const engineKeyFor = (modelType: ModelType): string => routeFor(modelType);
/** The models each engine key runs right now, for the console. */
export function modelsByEngine(): Map<string, ModelType[]> {
  const m = new Map<string, ModelType[]>();
  for (const t of MODEL_TYPES) { const k = routeFor(t); m.set(k, [...(m.get(k) ?? []), t]); }
  return m;
}

const engines = new Map<string, ResearchEngine>();
let override: ResearchEngine | null = null;

/** The engine adapter for a research model (or the test override). */
export function engineFor(modelType: ModelType): ResearchEngine {
  if (override) return override;
  return engineByKey(routeFor(modelType));
}

/** The engine adapter for an engine key (or the test override). */
export function engineByKey(key: string): ResearchEngine {
  if (override) return override;
  let e = engines.get(key);
  if (!e) {
    const f = ENGINE_FACTORIES[key];
    if (!f) throw new Error(`No research engine "${key}"`);
    e = f();
    engines.set(key, e);
  }
  return e;
}

/** Tests only: route every model to this engine (null puts the normal routes back). */
export function setEngineForTests(e: ResearchEngine | null): void {
  override = e;
}
