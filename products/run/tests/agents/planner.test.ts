import { describe, it, expect } from "vitest";
import { builtinPlanner, currentPlanner, langGraphPlanner, type PlanInput } from "@/products/run/agents/planner";

/**
 * The planner port: the LangGraph service (services/agents-orchestrator) and the built-in plan. The service's answer is
 * untrusted, so it is checked here; anything wrong makes the orchestrator fall back to the built-in plan.
 */

const input: PlanInput = { trigger: "daily", industry: "Dental", result: "Fill empty chairs", skills: [
  { key: "recall", version: "1.0.0", actions: ["find_overdue", "invite"], standing: "find_overdue" },
  { key: "follow_up", version: "1.0.0", actions: ["missed_call_text"], standing: null },
] };
const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("planner", () => {
  it("plans each skill's standing routine when built in", async () => {
    expect(await builtinPlanner.plan(input)).toEqual([{ skill: "recall", action: "find_overdue", input: {}, confidence: 1 }]);
  });

  it("posts to /plan with the token and returns the service's checked tasks", async () => {
    let seen: { url: string; auth: string | null; body: unknown } | null = null;
    const f = (async (url: string, init: RequestInit) => {
      seen = { url, auth: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) };
      return new Response(JSON.stringify({ tasks: [{ skill: "recall", action: "find_overdue", input: {}, confidence: 1 }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const p = langGraphPlanner({ url: "http://127.0.0.1:8210/", token: "x".repeat(40), fetch: f });
    expect(await p.plan(input)).toHaveLength(1);
    expect(seen).toMatchObject({ url: "http://127.0.0.1:8210/plan", auth: `Bearer ${"x".repeat(40)}`, body: input });
  });

  it("refuses an answer it can't trust", async () => {
    await expect(langGraphPlanner({ url: "http://x", fetch: answer(500, {}) }).plan(input)).rejects.toThrow();
    await expect(langGraphPlanner({ url: "http://x", fetch: answer(200, { tasks: [{ skill: "DROP TABLE", action: "x", confidence: 1 }] }) }).plan(input)).rejects.toThrow();
    await expect(langGraphPlanner({ url: "http://x", fetch: answer(200, { tasks: Array(51).fill({ skill: "recall", action: "invite", confidence: 1 }) }) }).plan(input)).rejects.toThrow();
  });

  it("uses the service only when its address is set, and refuses a non-http address", () => {
    expect(currentPlanner({}).name).toBe("builtin");
    expect(currentPlanner({ ASSISTANT_LANGGRAPH_URL: "http://127.0.0.1:8210" }).name).toBe("langgraph");
    expect(() => currentPlanner({ ASSISTANT_LANGGRAPH_URL: "file:///etc" })).toThrow();
  });
});
