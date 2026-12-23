/** Picks the engine adapter for each research model. Server-side only: which engine ran is never shown to a business. */
import { MODEL_TYPES, type ModelType } from "./types";
import type { EngineFactory, ResearchEngine } from "./contract";
import { mockEngine } from "./adapters/mock";
import { tinytroupeEngine } from "./adapters/tinytroupe";
import { concordiaEngine, concordiaConfigured } from "./adapters/concordia";
import { mirofishEngine } from "./adapters/mirofish";
import { agentsocietyEngine } from "./adapters/agentsociety";
import { mesaEngine } from "./adapters/mesa";
import { registryEntry } from "./engine-registry";
import { engineUrlOk } from "./adapters/http";

/**
 * Every adapter, by key. products/prove/tests/research/engine-contract.test.ts runs each of these through a full experiment for every
 * model it supports and checks the result is a valid ResearchResult, so a new adapter is covered the moment it is added.
 */
export const ENGINE_FACTORIES: Record<string, EngineFactory> = {
  mock: (o) => mockEngine(o),
  concordia: (o) => concordiaEngine(o),
  tinytroupe: (o) => tinytroupeEngine(o),
  mirofish: (o) => mirofishEngine(o),
  agentsociety: (o) => agentsocietyEngine(o),
  mesa: (o) => mesaEngine(o),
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
  const preferred = preferredEngine(modelType, env);
  if (preferred) return preferred;
  return defaultRoute(modelType, env);
}

/**
 * A secondary engine the super admin picked for a model (RESEARCH_ENGINE_<MODEL>, e.g. RESEARCH_ENGINE_MARKET=mesa).
 * Honoured only when the registry says that engine runs the model, it has an adapter, and its service is configured;
 * otherwise the default route stands. Engines are never run all at once: one engine per run.
 */
export function preferredEngine(modelType: ModelType, env: Record<string, string | undefined> = process.env): string | null {
  const key = (env[`RESEARCH_ENGINE_${modelType.toUpperCase()}`] ?? "").trim().toLowerCase();
  if (!key || key === "mock") return null;
  const entry = registryEntry(key);
  if (!entry || entry.role === "blocked" || !entry.runs.includes(modelType) || !ENGINE_FACTORIES[key] || !entry.urlEnv) return null;
  const configured = engineUrlOk(env[entry.urlEnv] ?? "") && (env.ENGINE_SERVICE_TOKEN ?? "").length >= 32;
  if (!configured) return null;
  // The Reaction safety switch applies to every Reaction engine.
  if (modelType === "reaction" && env.RESEARCH_REACTION_LIVE !== "true") return null;
  return key;
}

function defaultRoute(modelType: ModelType, env: Record<string, string | undefined>): string {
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
