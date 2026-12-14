import "server-only";
import { runModelCall, type ModelProvider } from "@/modules/integrations";
import type { AssistantModel, ModelRequest } from "./model";

/**
 * The AI gateway: the one door every model call goes through (AI layer map R4, docs/ai-layer-map.md and
 * docs/products/ai-layer/GUIDELINES.md). Today it carries the sales assistant's writer (briefs, follow-ups, lead and
 * call summaries, including Autopilot's drafts); research's model calls move here next, then the per-business AI
 * budget and the credit hold.
 *
 * Why one door: a live model call is a paid call to an outside provider, so it gets the same protection as every other
 * provider call (a deadline, retries, the breaker, the console's pause switch, an incident when it keeps failing) and
 * leaves a row in the call log naming the business and the purpose, so cost and failures can be traced per business.
 * The demo writer makes no network call, so it skips all of that and is never charged.
 */

/**
 * Why a model is being asked. Shown in the super admin's call log (never to businesses) and used to pick the model
 * provider. Each purpose is one kind of answer, so the log reads as "what the AI was doing" rather than one big total.
 */
export const PURPOSES = {
  "sales.brief": { provider: "assistant_llm", label: "Sales assistant: call prep" },
  "sales.follow_up": { provider: "assistant_llm", label: "Sales assistant: follow-up draft" },
  "sales.summary": { provider: "assistant_llm", label: "Sales assistant: lead summary" },
  "sales.call_summary": { provider: "assistant_llm", label: "Sales assistant: call summary" },
} as const satisfies Record<string, { provider: ModelProvider; label: string }>;

/** A purpose the gateway knows. Adding a new kind of model call starts with a line in PURPOSES. */
export type Purpose = keyof typeof PURPOSES;

/** Who the call is for. `tenantId` is required: every model call is made for one business (AI layer rule 1). */
export type GatewayCtx = { tenantId: string; userId: string | null };

/**
 * Asks the model for one answer. The request is already guarded (shared/security/prompt-guard.ts) and the answer is
 * still unchecked: callers validate it (modules/ai/check.ts) before anyone sees it. Throws on failure; callers turn
 * that into their plain "try again" message, and charge nothing.
 */
export async function ask(model: AssistantModel, purpose: Purpose, ctx: GatewayCtx, request: ModelRequest): Promise<unknown> {
  if (model.engine === "demo") return model.generate(request);
  return runModelCall({ provider: PURPOSES[purpose].provider, ctx, purpose }, (signal) => model.generate({ ...request, signal }));
}
