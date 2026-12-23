import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import * as A from "@/products/run/agents";
import { asOwner } from "../../../../tests/helpers/fixtures";
import { withSystem, withTenant } from "@/shared/db/tenant";
import { db, meta, runBusiness } from "./helpers";
import { CLEAN_APPROVALS_FOR_SUGGESTION } from "@/products/run/agents/types";
import type { Actor } from "@/platform/identity/permissions";

/**
 * The department head, the evidence log and the human hand-off (Run Stage 2).
 *
 * Every task an agent plans ends somewhere a person can see: done (with evidence), waiting for a decision in Approvals,
 * waiting in the specialist queue, deferred to an allowed time, or observed. Nothing is dropped. Every tool call is
 * checked by policy first, and every step writes to an evidence log nobody can edit.
 */

// Tuesday 2026-12-08 16:00 UTC = 10:00 in Dallas (area code 214). 03:30 UTC Wednesday = 21:30 Dallas.
const DAY = new Date("2026-12-08T16:00:00Z");
const NIGHT = new Date("2026-12-09T03:30:00Z");
const PHONE = "+12145550199";

type Call = { tool: string; input: Record<string, unknown> };
const calls: Call[] = [];
const undone: string[] = [];
let failNext = false;
const tool = (name: string, undoable = false): A.Tool => ({
  async run(_ctx, input) {
    if (failNext) { failNext = false; throw new Error("provider timed out"); }
    calls.push({ tool: name, input });
    return { ok: true, result: { done: true }, undoToken: undoable ? `undo-${calls.length}` : null };
  },
  ...(undoable ? { async undo(_ctx: A.ToolContext, token: string) { undone.push(token); } } : {}),
});

let biz: { tenantId: string; owner: Actor }, agentId: string;
const tasks = (where = "true", args: unknown[] = []) => db<{ id: string; skill: string; action: string; status: string }>(`select id, skill, action, status from agents.tasks where tenant_id = $1 and ${where} order by created_at`, [biz.tenantId, ...args]);
const evidence = (taskId: string) => db<{ kind: string; approver_id: string | null; tool: string | null; policy: { outcome: string } | null }>("select kind, approver_id, tool, policy from agents.evidence where task_id = $1 order by id", [taskId]);
const handoffFor = async (taskId: string) => (await db<{ id: string; queue: string; reason: string; status: string }>("select id, queue, reason, status from agents.handoffs where task_id = $1", [taskId]))[0];
const submit = async (t: Omit<A.TaskRequest, "agentId">) => {
  const r = await A.submitTask(biz.tenantId, { agentId, ...t });
  if (!r.ok) throw new Error(r.error);
  await A.runAgentJobs(20);
  return String(r.data!.taskId);
};

beforeAll(async () => {
  biz = await runBusiness();
  A.setJobTenantsForTests([biz.tenantId]);
  A.setClockForTests(() => DAY);
  const h = await A.hireAgent(biz.owner, meta, {});
  if (!h.ok) throw new Error(h.error);
  agentId = String(h.data!.agentId);
  await A.setLimits(biz.owner, meta, { agentId, limits: {
    hours: { start: "08:00", end: "20:00", timeZone: "America/Chicago", days: [1, 2, 3, 4, 5] },
    maxMoneyCents: 50_000, maxDiscountPct: 0, channels: ["sms", "calendar", "system", "email"], countries: ["US"] } });
  await A.recordConsent(biz.tenantId, { e164: PHONE, channels: ["sms"], source: "Patient intake form" });
});
beforeEach(() => { calls.length = 0; undone.length = 0; failNext = false; A.clearToolsForTests(); A.setClockForTests(() => DAY); });
afterAll(() => { A.clearToolsForTests(); A.setClockForTests(null); A.setJobTenantsForTests(null); });

describe("hiring an agent", () => {
  it("names it from its industry, labels it an AI agent and starts every action at a safe level", async () => {
    const [ag] = await db<{ display_name: string; industry: string; skills: { key: string; version: string }[]; status: string }>("select display_name, industry, skills, status from agents.hired where id = $1", [agentId]);
    expect(ag.display_name).toBe("Lawrence");
    expect(ag.industry).toBe("Dental");
    expect(ag.skills.map((s) => s.key)).toEqual(["recall", "reviews", "scheduling", "reporting"]);
    const levels = Object.fromEntries((await db<{ action: string; level: number }>("select action, level from agents.autonomy where agent_id = $1", [agentId])).map((r) => [r.action, r.level]));
    expect(levels["scheduling.offer_slot"]).toBe(2);   // sends: Draft
    expect(levels["scheduling.book"]).toBe(2);          // most actions start at Draft
    expect(levels["scheduling.find_gaps"]).toBe(3);     // reading the business's own systems
    expect(levels["reporting.daily_summary"]).toBe(3);
    const list = await A.listAgents(biz.owner);
    expect(list.ok && list.data![0]).toMatchObject({ name: "Lawrence", label: "AI agent" });
    expect((await db("select 1 from platform.audit_log where tenant_id = $1 and action = 'agent.hired'", [biz.tenantId])).length).toBe(1);
  });

  it("keeps unattended sending off for a new business", async () => {
    expect((await db<{ unattended_sends: boolean }>("select unattended_sends from agents.settings where tenant_id = $1", [biz.tenantId]))[0].unattended_sends).toBe(false);
    expect(await A.setAutonomy(biz.owner, meta, { agentId, action: "scheduling.offer_slot", level: 3 })).toMatchObject({ ok: false, error: expect.stringMatching(/approves every message/) });
  });

  it("refuses a level above an action's ceiling", async () => {
    expect(await A.setAutonomy(biz.owner, meta, { agentId, action: "follow_up.propose_payment_plan", level: 2 })).toMatchObject({ ok: false });
  });
});

describe("the department head plans from the result", () => {
  it("turns the result into standing tasks, does the safe ones and hands off what has no connection, once", async () => {
    A.registerTool("calendar.free_slots", tool("calendar.free_slots"));
    A.registerTool("report.write", tool("report.write"));
    expect(await A.startPlanning(biz.tenantId, agentId, "daily")).toMatchObject({ ok: true });
    await A.runAgentJobs(20);
    const planned = await tasks("trigger_kind = 'plan'");
    expect(planned.map((t) => `${t.skill}.${t.action}`).sort()).toEqual(["recall.find_overdue", "reporting.daily_summary", "reviews.find_recent", "scheduling.find_gaps"]);
    expect(calls.map((c) => c.tool).sort()).toEqual(["calendar.free_slots", "report.write"]);
    const byAction = Object.fromEntries(planned.map((t) => [`${t.skill}.${t.action}`, t]));
    expect(byAction["scheduling.find_gaps"].status).toBe("done");
    expect(byAction["recall.find_overdue"].status).toBe("handed_off");
    expect((await handoffFor(byAction["recall.find_overdue"].id)).reason).toBe("no_connection");
    // Planning again doesn't pile up a second "no connection" for the same tool.
    await A.startPlanning(biz.tenantId, agentId, "daily");
    await A.runAgentJobs(20);
    const open = await db("select 1 from agents.handoffs where tenant_id = $1 and reason = 'no_connection' and status = 'pending' and tool = 'records.search'", [biz.tenantId]);
    expect(open.length).toBe(1);
  });

  it("asks the LangGraph orchestrator service for the plan when it is set, and falls back when it fails", async () => {
    let asked = 0;
    A.setPlannerForTests({ name: "test", async plan(input) { asked++; expect(JSON.stringify(input)).not.toMatch(/\+1214/); return [{ skill: "reporting", action: "daily_summary", input: {}, confidence: 0.9 }]; } });
    A.registerTool("report.write", tool("report.write"));
    await A.startPlanning(biz.tenantId, agentId, "daily");
    await A.runAgentJobs(20);
    expect(asked).toBe(1);
    expect(calls.map((c) => c.tool)).toEqual(["report.write"]);
    // A failing service: the built-in plan runs instead, and the run says so.
    calls.length = 0;
    A.setPlannerForTests({ name: "test", async plan() { throw new Error("service down"); } });
    const run = await A.startPlanning(biz.tenantId, agentId, "fallback");
    await A.runAgentJobs(20);
    expect(calls.map((c) => c.tool)).toContain("report.write");
    const [r] = await db<{ planner: string; state: { fallback: string | null } }>("select planner, state from agents.runs where id = $1", [run.ok && run.data!.runId]);
    expect(r.planner).toBe("builtin");
    expect(r.state.fallback).toMatch(/service down/);
    A.setPlannerForTests(null);
  });

  it("starts each agent's daily cycle once a day on its own", async () => {
    const fresh = await runBusiness();
    const h = await A.hireAgent(fresh.owner, meta, {});
    A.setJobTenantsForTests([fresh.tenantId]);
    expect(await A.startDuePlanning()).toBeGreaterThanOrEqual(1);
    expect(await A.startDuePlanning()).toBe(0);
    const daily = await db("select 1 from agents.runs where agent_id = $1 and trigger = 'daily'", [h.ok && h.data!.agentId]);
    expect(daily.length).toBe(1);
    await A.runAgentJobs(20);
    A.setJobTenantsForTests([biz.tenantId]);
  });
});

describe("hand-off to a person", () => {
  it("holds a send at Draft in Approvals; the owner approves; the policy is checked again; then it sends", async () => {
    A.registerTool("sms.send", tool("sms.send"));
    const id = await submit({ skill: "scheduling", action: "offer_slot", input: {}, confidence: 0.95, target: { e164: PHONE, country: "US" } });
    expect(calls).toEqual([]);
    const h = await handoffFor(id);
    expect(h).toMatchObject({ queue: "approvals", reason: "draft", status: "pending" });
    const listed = await A.listHandoffs(biz.owner);
    expect(listed.ok && listed.data!.some((x) => x.id === h.id && x.agentName === "Lawrence")).toBe(true);
    expect(await A.decideHandoff(biz.owner, meta, { handoffId: h.id, decision: "approved" })).toMatchObject({ ok: true });
    await A.runAgentJobs(20);
    expect(calls.map((c) => c.tool)).toEqual(["sms.send"]);
    expect((await tasks("id = $2", [id]))[0].status).toBe("done");
    const ev = await evidence(id);
    expect(ev.map((e) => e.kind)).toEqual(["proposed", "handed_off", "decided", "acted"]);
    expect(ev.find((e) => e.kind === "decided")!.approver_id).toBe(biz.owner.userId);
    expect(ev.find((e) => e.kind === "acted")!.policy!.outcome).toBe("allow");
    // A decision can't be made twice.
    expect(await A.decideHandoff(biz.owner, meta, { handoffId: h.id, decision: "declined" })).toMatchObject({ ok: false });
  });

  it("declines with a reason and never sends", async () => {
    A.registerTool("sms.send", tool("sms.send"));
    const id = await submit({ skill: "scheduling", action: "offer_slot", input: {}, confidence: 0.95, target: { e164: PHONE, country: "US" } });
    const h = await handoffFor(id);
    expect(await A.decideHandoff(biz.owner, meta, { handoffId: h.id, decision: "declined", note: "Patient asked us not to" })).toMatchObject({ ok: true });
    await A.runAgentJobs(20);
    expect(calls).toEqual([]);
    expect((await tasks("id = $2", [id]))[0].status).toBe("declined");
  });

  it("sends low-confidence work to the specialist queue, even at a level that could act", async () => {
    A.registerTool("calendar.book", tool("calendar.book"));
    await A.setAutonomy(biz.owner, meta, { agentId, action: "scheduling.book", level: 3 });
    const id = await submit({ skill: "scheduling", action: "book", input: {}, confidence: 0.4 });
    expect(calls).toEqual([]);
    expect(await handoffFor(id)).toMatchObject({ queue: "specialist", reason: "low_confidence" });
  });

  it("sends high-risk work (a payment plan) to Approvals as a recommendation; approving never moves money", async () => {
    A.registerTool("payments.propose", tool("payments.propose"));
    // A second agent whose result needs follow-up (the first one's result doesn't).
    const second = await A.hireAgent(biz.owner, meta, { industry: "Dental", result: "Answer every call and book new patients" });
    const secondId = String(second.ok && second.data!.agentId);
    await A.setLimits(biz.owner, meta, { agentId: secondId, limits: { maxMoneyCents: 50_000 } });
    const r = await A.submitTask(biz.tenantId, { agentId: secondId, skill: "follow_up", action: "propose_payment_plan", input: { amountCents: 30_000 }, confidence: 0.99, amountCents: 30_000 });
    if (!r.ok) throw new Error(r.error);
    await A.runAgentJobs(20);
    const id = String(r.data!.taskId);
    const h = await handoffFor(id);
    expect(h).toMatchObject({ queue: "approvals", reason: "high_risk" });
    await A.decideHandoff(biz.owner, meta, { handoffId: h.id, decision: "approved" });
    await A.runAgentJobs(20);
    expect(calls).toEqual([]);
    expect((await tasks("id = $2", [id]))[0].status).toBe("done_by_person");
  });

  it("hands a policy block to the specialist with the reason, and never calls the tool", async () => {
    A.registerTool("sms.send", tool("sms.send"));
    const id = await submit({ skill: "recall", action: "invite", input: {}, confidence: 0.95, target: { e164: "+12145550111", country: "US" } });
    expect(calls).toEqual([]);
    expect(await handoffFor(id)).toMatchObject({ queue: "specialist", reason: "policy_block" });
    const ev = await evidence(id);
    expect(ev.some((e) => e.kind === "blocked" && e.policy?.outcome === "block")).toBe(true);
  });

  it("defers an approved text until calling hours, then sends it", async () => {
    A.registerTool("sms.send", tool("sms.send"));
    const id = await submit({ skill: "scheduling", action: "offer_slot", input: {}, confidence: 0.95, target: { e164: PHONE, country: "US" } });
    A.setClockForTests(() => NIGHT);
    await A.decideHandoff(biz.owner, meta, { handoffId: (await handoffFor(id)).id, decision: "approved" });
    await A.runAgentJobs(20);
    expect(calls).toEqual([]);
    expect((await tasks("id = $2", [id]))[0].status).toBe("deferred");
    await asOwner("update agents.jobs set run_after = now() where task_id = $1 and status = 'queued'", [id]);
    A.setClockForTests(() => new Date("2026-12-09T15:00:00Z"));
    await A.runAgentJobs(20);
    expect(calls.map((c) => c.tool)).toEqual(["sms.send"]);
  });

  it("acts alone inside limits when the level allows, and hands a tool failure to the specialist and steps down", async () => {
    A.registerTool("calendar.book", tool("calendar.book"));
    await A.setAutonomy(biz.owner, meta, { agentId, action: "scheduling.book", level: 3 });
    const ok = await submit({ skill: "scheduling", action: "book", input: {}, confidence: 0.95 });
    expect((await tasks("id = $2", [ok]))[0].status).toBe("done");
    failNext = true;
    const bad = await submit({ skill: "scheduling", action: "book", input: {}, confidence: 0.95 });
    // The job retries; a failure that keeps failing is handed off. Run the retries.
    for (let i = 0; i < 6; i++) { failNext = true; await asOwner("update agents.jobs set run_after = now() where task_id = $1 and status = 'queued'", [bad]); await A.runAgentJobs(5); }
    expect(await handoffFor(bad)).toMatchObject({ queue: "specialist", reason: "tool_error" });
    expect((await db<{ level: number }>("select level from agents.autonomy where agent_id = $1 and action = 'scheduling.book'", [agentId]))[0].level).toBe(2);
  });
});

describe("pause", () => {
  it("holds all work while the company is paused, without losing it, and picks it up on resume", async () => {
    A.registerTool("report.write", tool("report.write"));
    expect(await A.pause(biz.owner, meta, {})).toMatchObject({ ok: true });
    const id = await submit({ skill: "reporting", action: "daily_summary", input: {}, confidence: 1 });
    expect(calls).toEqual([]);
    expect((await tasks("id = $2", [id]))[0].status).toBe("planned");
    await A.resume(biz.owner, meta, {});
    await asOwner("update agents.jobs set run_after = now() where task_id = $1 and status = 'queued'", [id]);
    await A.runAgentJobs(20);
    expect(calls.map((c) => c.tool)).toEqual(["report.write"]);
  });

  it("pauses one agent on its own", async () => {
    A.registerTool("report.write", tool("report.write"));
    await A.pause(biz.owner, meta, { agentId });
    const id = await submit({ skill: "reporting", action: "daily_summary", input: {}, confidence: 1 });
    expect(calls).toEqual([]);
    await A.resume(biz.owner, meta, { agentId });
    await asOwner("update agents.jobs set run_after = now() where task_id = $1 and status = 'queued'", [id]);
    await A.runAgentJobs(20);
    expect(calls.length).toBe(1);
  });
});

describe("earned autonomy and step-down", () => {
  it("suggests a level up after clean approvals; the owner accepts it; a complaint steps it down", async () => {
    A.registerTool("calendar.book", tool("calendar.book"));
    await A.setAutonomy(biz.owner, meta, { agentId, action: "scheduling.book", level: 2 });
    await asOwner("update agents.autonomy set clean_approvals = $2 where agent_id = $1 and action = 'scheduling.book'", [agentId, CLEAN_APPROVALS_FOR_SUGGESTION - 1]);
    const id = await submit({ skill: "scheduling", action: "book", input: {}, confidence: 0.95 });
    await A.decideHandoff(biz.owner, meta, { handoffId: (await handoffFor(id)).id, decision: "approved" });
    const [row] = await db<{ level: number; suggested_level: number | null }>("select level, suggested_level from agents.autonomy where agent_id = $1 and action = 'scheduling.book'", [agentId]);
    expect(row).toEqual({ level: 2, suggested_level: 3 });
    expect(await A.acceptSuggestion(biz.owner, meta, { agentId, action: "scheduling.book" })).toMatchObject({ ok: true });
    expect((await db<{ level: number }>("select level from agents.autonomy where agent_id = $1 and action = 'scheduling.book'", [agentId]))[0].level).toBe(3);
    expect(await A.reportIncident(biz.owner, meta, { agentId, action: "scheduling.book", kind: "complaint", note: "Booked the wrong chair" })).toMatchObject({ ok: true });
    expect((await db<{ level: number }>("select level from agents.autonomy where agent_id = $1 and action = 'scheduling.book'", [agentId]))[0].level).toBe(2);
    expect((await db("select 1 from platform.audit_log where tenant_id = $1 and action = 'agent.stepped_down'", [biz.tenantId])).length).toBeGreaterThan(0);
  });
});

describe("undo and why", () => {
  it("undoes a reversible action inside the window, once, and explains every action from its evidence", async () => {
    A.registerTool("calendar.book", tool("calendar.book", true));
    await A.setAutonomy(biz.owner, meta, { agentId, action: "scheduling.book", level: 3 });
    const id = await submit({ skill: "scheduling", action: "book", input: {}, confidence: 0.91 });
    const why = await A.explain(biz.owner, id);
    expect(why.ok).toBe(true);
    if (why.ok) {
      expect(why.data).toMatchObject({ agentName: "Lawrence", label: "AI agent", level: 3, mode: "act", confidence: 0.91, approvedBy: null });
      expect(why.data!.policy.map((c) => c.name)).toContain("quiet_hours");
      expect(why.data!.rule).toMatch(/Act within limits/);
    }
    expect(await A.undo(biz.owner, meta, { taskId: id })).toMatchObject({ ok: true });
    expect(undone.length).toBe(1);
    expect((await tasks("id = $2", [id]))[0].status).toBe("undone");
    expect(await A.undo(biz.owner, meta, { taskId: id })).toMatchObject({ ok: false });
  });

  it("refuses an undo after the window or for an action that can't be undone", async () => {
    A.registerTool("calendar.book", tool("calendar.book", true));
    A.registerTool("report.write", tool("report.write"));
    const id = await submit({ skill: "scheduling", action: "book", input: {}, confidence: 0.95 });
    A.setClockForTests(() => new Date(DAY.getTime() + 2 * 3600_000));
    expect(await A.undo(biz.owner, meta, { taskId: id })).toMatchObject({ ok: false });
    A.setClockForTests(() => DAY);
    const rep = await submit({ skill: "reporting", action: "daily_summary", input: {}, confidence: 1 });
    expect(await A.undo(biz.owner, meta, { taskId: rep })).toMatchObject({ ok: false });
  });
});

describe("nothing is silently dropped, and the evidence log can't be changed", () => {
  it("leaves no task unfinished without a place a person can see, and every task has evidence", async () => {
    const stuck = await tasks("status in ('running')");
    expect(stuck).toEqual([]);
    const all = await tasks();
    for (const t of all) {
      expect((await evidence(t.id)).length, `${t.skill}.${t.action} ${t.status}`).toBeGreaterThan(0);
      if (t.status === "handed_off" || t.status === "awaiting_approval") expect(await handoffFor(t.id)).toBeTruthy();
    }
  });

  it("refuses to update or delete evidence, even for the owner and the system", async () => {
    const owner = { tenantId: biz.tenantId, userId: biz.owner.userId, role: "owner" as const };
    await expect(withTenant(owner, (q) => q.query("update agents.evidence set kind = 'acted' where tenant_id = $1", [biz.tenantId]))).rejects.toThrow();
    await expect(withTenant(owner, (q) => q.query("delete from agents.evidence where tenant_id = $1", [biz.tenantId]))).rejects.toThrow();
    await expect(withSystem(biz.tenantId, (q) => q.query("update agents.evidence set kind = 'acted' where tenant_id = $1", [biz.tenantId]))).rejects.toThrow();
    await expect(asOwner("update agents.evidence set kind = 'acted' where tenant_id = $1", [biz.tenantId])).rejects.toThrow(/append-only/);
  });
});

describe("unattended sending", () => {
  it("is only turned on by the owner, audited, and then a level-3 send acts alone", async () => {
    A.registerTool("sms.send", tool("sms.send"));
    expect(await A.setUnattendedSends(biz.owner, meta, { on: true })).toMatchObject({ ok: true });
    expect((await db("select 1 from platform.audit_log where tenant_id = $1 and action = 'agent.unattended_sends_changed'", [biz.tenantId])).length).toBe(1);
    expect(await A.setAutonomy(biz.owner, meta, { agentId, action: "scheduling.offer_slot", level: 3 })).toMatchObject({ ok: true });
    await submit({ skill: "scheduling", action: "offer_slot", input: {}, confidence: 0.95, target: { e164: PHONE, country: "US" } });
    expect(calls.map((c) => c.tool)).toEqual(["sms.send"]);
    // Turning it off again pulls every send back to Draft at once.
    await A.setUnattendedSends(biz.owner, meta, { on: false });
    expect((await db<{ level: number }>("select level from agents.autonomy where agent_id = $1 and action = 'scheduling.offer_slot'", [agentId]))[0].level).toBe(2);
  });
});
