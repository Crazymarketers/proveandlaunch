/**
 * The research AI model for one run's create call. Engine services in LLM_MODE=app hold no key: they take this,
 * keep it in memory for that run only, and drop it when the run ends. Nothing when no model is set (the service
 * then answers llm_not_configured in app mode, or uses its own mode otherwise).
 */
import { researchModelCredentials } from "@/platform/integrations";
import type { EngineOptions, RunLlm } from "../contract";

/** The research AI model handed to one run, or nothing when none is set. */
export async function runLlm(o: EngineOptions): Promise<{ llm?: RunLlm }> {
  const creds = await (o.llm ?? researchModelCredentials)();
  return creds ? { llm: creds } : {};
}
