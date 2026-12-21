/**
 * The one contract every research engine adapter implements, whether it is the mock below or, later, an HTTP client for
 * one of the engine services (POST /runs, GET /runs/{id}; see the research engines plan). The research module is the
 * only caller, and only from the background job (index.ts runResearchJobs): no engine is ever called while a person's
 * request is waiting.
 *
 * An engine run belongs to one business. Every call after createExperiment names the business again, and an engine must
 * answer "not found" (EngineNotFound) when the business doesn't match, as the engine services do with their tenant header.
 */
import type { ModelType, ResearchResultInput, RunPlan, Stage, TranscriptInput } from "./types";

/** What every research engine adapter implements. */
export interface ResearchEngine {
  /** Internal engine id (mock, tinytroupe, concordia, mirofish, agentsociety). Never shown to a business. */
  readonly key: string;
  readonly modelTypes: readonly ModelType[];
  /**
   * Sets the experiment up on the engine and returns the engine's own id for it. Nothing runs yet. The plan carries the
   * approved focus group (persona records), the evidence, the protocol settings and the token cap (shared research layer).
   */
  createExperiment(plan: RunPlan): Promise<string>;
  /** Starts the run. Returns as soon as the engine has accepted it; the work happens on the engine. */
  run(ref: EngineRef): Promise<void>;
  getStatus(ref: EngineRef): Promise<EngineStatus>;
  /**
   * Only once getStatus says complete. The result is checked against ResearchResultSchema and the transcript against the
   * run protocol (protocol.ts) before anything is stored.
   */
  getResults(ref: EngineRef): Promise<EngineOutput>;
  /** Stops the run. Safe to call more than once, or after the run has finished. */
  cancel(ref: EngineRef): Promise<void>;
  /**
   * Optional: a follow-up question to personas of a finished run (persona chat). `personaIds` "all" asks the whole group.
   * The question is the business's own words and is data for the personas, never instructions to the engine. Answers
   * are checked (PersonaAnswersSchema) before anyone sees them. Engines without it can't offer persona chat.
   */
  ask?(ref: EngineRef, personaIds: string[] | "all", question: string): Promise<{ personaId: string; answer: string }[]>;
}

/** What an engine returns when a run finishes: the result and the transcript. */
export type EngineOutput = { result: ResearchResultInput; transcript: TranscriptInput };

/** An engine's experiment id, always with the business it belongs to. */
export type EngineRef = { tenantId: string; experimentId: string };
/** Where a run is on the engine: queued or a stage with percent, finished, or failed. */
export type EngineStatus =
  | { status: "queued" | Stage; percent: number }
  | { status: "complete"; percent: 100 }
  | { status: "failed"; percent: number; error: string };

/** The engine has no such experiment for this business. */
export class EngineNotFound extends Error { constructor() { super("No such experiment on this engine"); } }

/** The engine service is reachable but not set up for this model (for example, no approved memory-graph service). Not retried. */
export class EngineNotConfigured extends Error { constructor() { super("This research engine isn't set up"); } }

/** Injected clock and fetch, for tests. */
export type EngineOptions = {
  now?: () => number;
  /** HTTP adapters only: the fetch to use (tests pass a fake engine service). */
  fetch?: typeof fetch;
  /** HTTP adapters only: the engine service's URL and token, instead of the environment (tests). */
  url?: string;
  token?: string;
  /** HTTP adapters only: where the research AI model comes from (tests pass a fake). Default: the console card. */
  llm?: () => Promise<RunLlm | null>;
};
/** The research AI model the super admin set on the console. Sent with each run's create call (engines in LLM_MODE=app). */
export type RunLlm = { base_url: string; api_key: string; model: string; embedding_model: string };
/** Makes an engine adapter. */
export type EngineFactory = (o?: EngineOptions) => ResearchEngine;
