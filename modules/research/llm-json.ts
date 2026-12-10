import "server-only";
import type { RunLlm } from "./contract";

/**
 * One call to the research AI model the super admin set on the console (an OpenAI-compatible chat endpoint), asking for
 * a single JSON object. Used by the brief autofill and the use-case reader. The model has no tools, so text we pass it
 * can only shape words; callers fence untrusted material and check every answer against a fixed shape before use.
 */

export type Http = (url: string, init: RequestInit) => Promise<Response>;
/** Longest wait for one answer. */
export const LLM_MS = 60_000;

/** Asks for one JSON object. Throws when the model answers with an error or with no JSON object. */
export async function askJson(llm: RunLlm, system: string, user: string, h: Http, o: { maxTokens?: number; temperature?: number } = {}): Promise<{ json: Record<string, unknown>; tokens: number }> {
  const call = async (jsonMode: boolean) => h(`${llm.base_url.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST", signal: AbortSignal.timeout(LLM_MS), redirect: "manual",
    headers: { authorization: `Bearer ${llm.api_key}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ model: llm.model, temperature: o.temperature ?? 0.2, max_tokens: o.maxTokens ?? 3000, ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
      messages: [{ role: "system", content: system }, { role: "user", content: user }] }),
  });
  let res = await call(true);
  if (res.status === 400) res = await call(false); // some providers don't take a JSON mode
  if (!res.ok) throw new Error(`research model answered ${res.status}`);
  const j = (await res.json()) as { choices?: { message?: { content?: unknown } }[]; usage?: { total_tokens?: unknown } };
  const content = String(j.choices?.[0]?.message?.content ?? "");
  const start = content.indexOf("{"), end = content.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("research model gave no JSON");
  const json = JSON.parse(content.slice(start, end + 1)) as unknown;
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("research model gave no JSON object");
  return { json: json as Record<string, unknown>, tokens: Math.max(0, Math.min(2_000_000, Math.round(Number(j.usage?.total_tokens) || 0))) };
}
