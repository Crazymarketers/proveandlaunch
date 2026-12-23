/**
 * The AI gateway: the one door every model call goes through (AI layer map R4, docs/ai-layer-map.md and
 * docs/products/ai-layer/GUIDELINES.md). It carries the sales assistant's writer (briefs, follow-ups, lead and call
 * summaries, including Autopilot's drafts) and research's model calls (brief reading, use case, panel plan, reading
 * discussions, writing personas). The per-business AI budget and the credit hold come next.
 *
 * Why one door: a live model call is a paid call to an outside provider, so it gets the same protection as every other
 * provider call (a deadline, retries, the breaker, the console's pause switch, an incident when it keeps failing) and
 * leaves a row in the call log naming the business and the purpose, so cost and failures can be traced per business.
 * The demo writer makes no network call, so it skips all of that and is never charged.
 */
import "server-only";
import { runModelCall, type ModelProvider } from "@/platform/integrations";
import type { AssistantModel, ModelRequest } from "./model";

/**
 * Why a model is being asked. Shown in the super admin's call log (never to businesses) and used to pick the model
 * provider. Each purpose is one kind of answer, so the log reads as "what the AI was doing" rather than one big total.
 */
export const PURPOSES = {
  "sales.brief": { provider: "assistant_llm", label: "Sales assistant: call prep" },
  "sales.follow_up": { provider: "assistant_llm", label: "Sales assistant: follow-up draft" },
  "sales.summary": { provider: "assistant_llm", label: "Sales assistant: lead summary" },
  "sales.call_summary": { provider: "assistant_llm", label: "Sales assistant: call summary" },
  "research.brief_read": { provider: "research_llm", label: "Research: read a typed brief" },
  "research.brief_autofill": { provider: "research_llm", label: "Research: fill a brief from the web" },
  "research.use_case": { provider: "research_llm", label: "Research: understand the use case" },
  "research.panel_plan": { provider: "research_llm", label: "Research: plan the panel" },
  "research.discussions": { provider: "research_llm", label: "Research: read online discussions" },
  "research.personas": { provider: "research_llm", label: "Research: write personas" },
} as const satisfies Record<string, { provider: ModelProvider; label: string }>;

/** A purpose the gateway knows. Adding a new kind of model call starts with a line in PURPOSES. */
export type Purpose = keyof typeof PURPOSES;

/** Who the call is for. `tenantId` is required: every model call is made for one business (AI layer rule 1). */
export type GatewayCtx = { tenantId: string; userId: string | null };

/**
 * Asks the model for one answer. The request is already guarded (shared/security/prompt-guard.ts) and the answer is
 * still unchecked: callers validate it (platform/ai/check.ts) before anyone sees it. Throws on failure; callers turn
 * that into their plain "try again" message, and charge nothing.
 */
export async function ask(model: AssistantModel, purpose: Purpose, ctx: GatewayCtx, request: ModelRequest): Promise<unknown> {
  if (model.engine === "demo") return model.generate(request);
  return call(purpose, ctx, (signal) => model.generate({ ...request, signal }));
}

/**
 * Runs one live model call for a purpose: the lower-level door, for callers that hold their own client (research's
 * OpenAI-compatible endpoint). `exec` must pass the signal to its HTTP call and throw an error carrying the HTTP
 * `status` when the provider answers with an error, so busy answers are retried and a refused key opens the breaker.
 */
export function call<T>(purpose: Purpose, ctx: GatewayCtx, exec: (signal: AbortSignal) => Promise<T>): Promise<T> {
  return runModelCall({ provider: testProvider ?? PURPOSES[purpose].provider, ctx, purpose }, exec);
}

let testProvider: `test_${string}` | null = null;
/**
 * Tests only: send every purpose to a provider row of the test's own. Breaker state is shared by every test file that
 * uses a provider, so a test that trips the breaker on purpose must not trip the real model providers' breakers while
 * other files run against them in parallel.
 */
export function setGatewayProviderForTests(key: `test_${string}` | null) { testProvider = key; }
