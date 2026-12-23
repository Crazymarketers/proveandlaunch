/**
 * The AI assistant's live writer adapter (Anthropic Messages API). Only the ai module's model port uses it; the key
 * stays on the server and the provider is never named to businesses.
 */

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { AssistantModel } from "../model";
import { SCHEMAS } from "../schemas";

const DEFAULT_MODEL = "claude-opus-5-5";

/**
 * Live writer adapter. One request per task, no tools (the model can't fetch, send or look anything up),
 * a JSON schema for the answer, and the key only in the client's auth header. If the model declines, the
 * server-side fallback retries on another model in the same call; a refusal or cut-off answer still fails.
 */
export function anthropicModel(o: { apiKey: string; model?: string; fetch?: typeof fetch }): AssistantModel {
  // Base URL and credentials are pinned, so stray environment variables can never redirect requests or swap the key.
  // No client retries: the gateway's runtime retries (and counts failures for the breaker), so retrying here too would
  // multiply the waits. The client timeout is a backstop; the gateway's signal is the real deadline.
  const client = new Anthropic({ apiKey: o.apiKey, authToken: null, baseURL: "https://api.anthropic.com", fetch: o.fetch, maxRetries: 0, timeout: 60_000 });
  return {
    engine: "live",
    async generate(r) {
      const res = await client.beta.messages.parse({
        model: o.model ?? DEFAULT_MODEL,
        max_tokens: 4000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: r.prompt.system,
        messages: [{ role: "user", content: r.prompt.user }],
        output_config: { effort: "low", format: betaZodOutputFormat(SCHEMAS[r.task]) },
      }, { signal: r.signal });
      if (res.stop_reason !== "end_turn") throw new Error(`assistant stopped: ${res.stop_reason}`);
      if (!res.parsed_output) throw new Error("assistant answer did not match the schema");
      return res.parsed_output;
    },
  };
}
