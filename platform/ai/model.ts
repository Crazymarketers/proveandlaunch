/**
 * The assistant's model port. One adapter per provider; the rest of the app only sees "demo" or "live",
 * never a provider name. The prompt is already guarded; `facts` are the same cleaned sources, for the demo writer.
 */
import type { Task } from "./schemas";
import type { Facts } from "./context";
import { mockModel } from "./adapters/mock";
import { anthropicModel } from "./adapters/anthropic";

/** One request to the model: the task, the already-guarded prompt and the cleaned facts. */
export type ModelRequest = { task: Task; prompt: { system: string; user: string }; facts: Facts;
  /** The gateway's deadline (platform/ai/gateway.ts): a live adapter passes it to its HTTP call so a late answer is cut off. */
  signal?: AbortSignal };
/** A writer adapter: takes a guarded request and returns the raw answer, which check.ts then validates. */
export interface AssistantModel {
  engine: "demo" | "live";
  generate(r: ModelRequest): Promise<unknown>;
}

/** Live only when switched on and a key is set on the server (a Worker secret). Otherwise the demo writer, which needs no network. */
export function modelFromEnv(env: Record<string, string | undefined> = process.env): AssistantModel {
  if (env.AI_ADAPTER === "live" && env.ANTHROPIC_API_KEY) return anthropicModel({ apiKey: env.ANTHROPIC_API_KEY, model: env.AI_MODEL || undefined });
  return mockModel;
}

let override: AssistantModel | null = null;
/** Tests only: swap the model. */
export function setModelForTests(m: AssistantModel | null) { override = m; }
/** The writer in use: a test override, else the live writer when its key is set, else the demo writer. */
export const currentModel = (): AssistantModel => override ?? modelFromEnv();
