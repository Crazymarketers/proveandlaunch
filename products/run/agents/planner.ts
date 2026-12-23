/**
 * The department head's planner: turns a hired agent's result into the tasks for one cycle.
 *
 * Two planners behind one port:
 * - `langGraphPlanner`: our LangGraph orchestrator service (services/agents-orchestrator, MIT LangGraph, self-hosted),
 *   set with ASSISTANT_LANGGRAPH_URL. It gets only the agent's industry, result and skills: no customer, patient or
 *   conversation data ever goes to it, so it needs no masking or BAA. Its answer is untrusted and checked here.
 * - `builtinPlanner`: the same plan in code (each skill's standing task), used when the service isn't set up or fails.
 *
 * The plan is only a list of proposals. Durable state lives in our own database and queue (agents.runs, agents.jobs),
 * and every task still goes through the policy check and the autonomy engine before anything happens.
 */

import { z } from "zod";

/** What the planner is told: nothing personal. */
export type PlanInput = {
  trigger: string;
  industry: string;
  result: string;
  skills: { key: string; version: string; actions: string[]; standing: string | null }[];
};
/** One proposed task. */
export type TaskSpec = { skill: string; action: string; input: Record<string, unknown>; confidence: number };
/** A planner. */
export type Planner = { name: string; plan(input: PlanInput): Promise<TaskSpec[]> };

/** Each skill's standing task, at full confidence (it is a fixed routine, not a judgement). */
export const builtinPlanner: Planner = {
  name: "builtin",
  async plan(input) {
    return input.skills.filter((s) => s.standing).map((s) => ({ skill: s.key, action: s.standing!, input: {}, confidence: 1 }));
  },
};

const Answer = z.object({
  tasks: z.array(z.object({
    skill: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/),
    action: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/),
    input: z.record(z.string(), z.unknown()).default({}),
    confidence: z.number().min(0).max(1),
  })).max(50),
});

/** Our LangGraph service. Throws on any failure; the orchestrator then falls back to the built-in plan. */
export function langGraphPlanner(c: { url: string; token?: string | null; fetch?: typeof fetch; timeoutMs?: number }): Planner {
  const f = c.fetch ?? fetch;
  return {
    name: "langgraph",
    async plan(input) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (c.token) headers.authorization = `Bearer ${c.token}`;
      const res = await f(`${c.url.replace(/\/$/, "")}/plan`, { method: "POST", headers, body: JSON.stringify(input), signal: AbortSignal.timeout(c.timeoutMs ?? 15_000), redirect: "manual" });
      if (!res.ok) throw new Error(`The orchestrator service answered ${res.status}`);
      const parsed = Answer.safeParse(await res.json());
      if (!parsed.success) throw new Error("The orchestrator service gave a plan we can't read");
      return parsed.data.tasks;
    },
  };
}

let override: Planner | null = null;
/** Replaces the planner (tests only). */
export function setPlannerForTests(p: Planner | null): void { override = p; }

/**
 * The planner to use: a test override, our LangGraph service when ASSISTANT_LANGGRAPH_URL is set (with the token pasted
 * for it on Console → Integrations → Personal assistant tools), else the built-in one.
 */
export function currentPlanner(env: Record<string, string | undefined> = process.env, token: string | null = null): Planner {
  if (override) return override;
  const url = env.ASSISTANT_LANGGRAPH_URL;
  if (!url) return builtinPlanner;
  const u = new URL(url);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("ASSISTANT_LANGGRAPH_URL must be an http(s) address");
  return langGraphPlanner({ url: u.toString(), token });
}
