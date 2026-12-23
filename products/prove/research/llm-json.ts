/**
 * One call to the research AI model the super admin set on the console (an OpenAI-compatible chat endpoint), asking for
 * a single JSON object. Used by the brief autofill and the use-case reader. The model has no tools, so text we pass it
 * can only shape words; callers fence untrusted material and check every answer against a fixed shape before use.
 */
import "server-only";
import type { RunLlm } from "./contract";
import { call, type Purpose } from "@/platform/ai/gateway";

/** The fetch the model calls use; tests swap in their own. */
export type Http = (url: string, init: RequestInit) => Promise<Response>;

/** Who a research model call is for and why: the business (every call is for one), the person if any, and the purpose. */
export type ResearchCall = { tenantId: string; userId: string | null; purpose: Extract<Purpose, `research.${string}`> };

/**
 * Asks for one JSON object, through the AI gateway (platform/ai/gateway.ts): a deadline, a retry when the provider is
 * busy, the breaker and the console's pause switch, and a call-log row naming the business and the purpose. Throws
 * when the model answers with an error, the gateway refuses the call, or the answer holds no JSON object; every
 * caller falls back to its rules-based reading then.
 */
export async function askJson(llm: RunLlm, system: string, user: string, h: Http, o: { maxTokens?: number; temperature?: number }, who: ResearchCall): Promise<{ json: Record<string, unknown>; tokens: number }> {
  return call(who.purpose, { tenantId: who.tenantId, userId: who.userId }, async (signal) => {
    const once = (jsonMode: boolean) => h(`${llm.base_url.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST", signal, // the gateway's deadline (MODEL_LIMITS.timeoutMs) cuts the call off
      redirect: "manual", // the key and the brief go only to the address the super admin set, never where it points us
      headers: { authorization: `Bearer ${llm.api_key}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ model: llm.model, temperature: o.temperature ?? 0.2, max_tokens: o.maxTokens ?? 3000, ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
        messages: [{ role: "system", content: system }, { role: "user", content: user }] }),
    });
    let res = await once(true);
    if (res.status === 400) res = await once(false); // some providers don't take a JSON mode
    // The status rides on the error so the gateway can tell a busy provider (retry) from a refused key (breaker).
    if (!res.ok) throw Object.assign(new Error(`research model answered ${res.status}`), { status: res.status, headers: res.headers });
    const j = (await res.json()) as { choices?: { message?: { content?: unknown } }[]; usage?: { total_tokens?: unknown } };
    const content = String(j.choices?.[0]?.message?.content ?? "");
    const start = content.indexOf("{"), end = content.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("research model gave no JSON");
    const json = JSON.parse(content.slice(start, end + 1)) as unknown;
    if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("research model gave no JSON object");
    return { json: json as Record<string, unknown>, tokens: Math.max(0, Math.min(2_000_000, Math.round(Number(j.usage?.total_tokens) || 0))) };
  });
}
