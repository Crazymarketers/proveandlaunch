/**
 * The tool port: how an agent's task reaches the outside world. A skill action names a tool (for example `sms.send`);
 * Stage 3 registers the real adapters (RingCentral, Telnyx, NexHealth, the calendars, mail) behind these names, under
 * the integrations module's rules. Until a tool is registered, a task that needs it waits for a person with
 * "no connection" rather than failing quietly.
 *
 * The orchestrator calls a tool only after the policy check and the autonomy engine allow it. A tool says where its data
 * goes (`destination`), so the policy check can refuse health or legal data to a provider without a BAA.
 */

import type { Destination } from "./types";

/** Who the tool is acting for. Never personal data; the input carries what the task needs. */
export type ToolContext = { tenantId: string; agentId: string; taskId: string };
/**
 * A tool's answer: a small result for the evidence log (ids and counts, never a person's details: the evidence log can't
 * be edited or erased) and, for reversible actions, a token to undo it.
 */
export type ToolResult = { ok: true; result: Record<string, unknown>; undoToken?: string | null };
/** One tool. `undo` exists only for actions that can be reversed (a booking can; a sent text can't). */
export type Tool = {
  destination?: Destination;
  run(ctx: ToolContext, input: Record<string, unknown>): Promise<ToolResult>;
  undo?(ctx: ToolContext, token: string): Promise<void>;
};

const tools = new Map<string, Tool>();
const NAME = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;

/** Registers the adapter behind a tool name (Stage 3 adapters call this at import time). */
export function registerTool(name: string, tool: Tool): void {
  if (!NAME.test(name)) throw new Error(`A tool name looks like sms.send, not "${name}"`);
  tools.set(name, tool);
}
/** The tool behind a name, or undefined when no connection provides it yet. */
export const getTool = (name: string): Tool | undefined => tools.get(name);
/** Clears every registered tool (tests only). */
export function clearToolsForTests(): void { tools.clear(); }
