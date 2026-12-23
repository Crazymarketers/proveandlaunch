import { describe, it, expect } from "vitest";
import { anthropicModel } from "@/platform/ai/adapters/anthropic";
import { modelFromEnv } from "@/platform/ai/model";

const brief = { research: [{ text: "Hiring", sources: ["S1"] }], talkingPoints: [{ text: "Ask about January", sources: ["S1"] }], questions: [], nextAction: { text: "Send price", sources: ["S1"] } };
const request = { task: "brief" as const, prompt: { system: "rules", user: "<data>" }, facts: null as never };

function fakeFetch(reply: unknown, status = 200) {
  const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const f = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(reply), { status, headers: { "content-type": "application/json", "request-id": "req_test" } });
  };
  return { f: f as typeof fetch, calls };
}
const message = (text: string, stop = "end_turn") => ({ id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text }],
  stop_reason: stop, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } });

describe("live writer adapter", () => {
  it("sends the guarded prompt with a JSON schema and the key only in the auth header", async () => {
    const { f, calls } = fakeFetch(message(JSON.stringify(brief)));
    const out = await anthropicModel({ apiKey: "sk-ant-test-123", fetch: f }).generate(request);
    expect(out).toEqual(brief);
    const c = calls[0];
    expect(c.url).toMatch(/\/v1\/messages/);
    expect(c.headers.get("authorization")).toBe("Bearer sk-ant-test-123");
    expect(c.url.startsWith("https://api.anthropic.com/")).toBe(true);
    expect(c.body.model).toBe("claude-opus-5-5");
    expect(c.body.system).toBe("rules");
    expect(JSON.stringify(c.body)).not.toContain("sk-ant-test-123");
    expect((c.body.output_config as { format: { type: string } }).format.type).toBe("json_schema");
    expect(c.body.tools).toBeUndefined();
  });

  it("treats a refusal or a cut-off answer as a failure", async () => {
    await expect(anthropicModel({ apiKey: "k", fetch: fakeFetch(message("", "refusal")).f }).generate(request)).rejects.toThrow();
    await expect(anthropicModel({ apiKey: "k", fetch: fakeFetch(message("{\"research\":", "max_tokens")).f }).generate(request)).rejects.toThrow();
  });

  it("stays on the demo writer unless switched on with a key", () => {
    expect(modelFromEnv({}).engine).toBe("demo");
    expect(modelFromEnv({ AI_ADAPTER: "live" }).engine).toBe("demo");
    expect(modelFromEnv({ ANTHROPIC_API_KEY: "k" }).engine).toBe("demo");
    expect(modelFromEnv({ AI_ADAPTER: "live", ANTHROPIC_API_KEY: "k" }).engine).toBe("live");
  });
});
