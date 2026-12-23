import { describe, it, expect, beforeAll } from "vitest";
import * as A from "@/products/run/agents";
import { remember, recall, purgeExpiredMemory } from "@/products/run/agents/memory";
import { eraseAgentSubjects } from "@/products/run/agents/erase";
import { hashSubject } from "@/platform/privacy";
import { withPlatform, withSystem, withTenant } from "@/shared/db/tenant";
import { ForbiddenError } from "@/platform/identity/errors";
import { makeUser, PLATFORM_ACTOR, asOwner } from "../../../../tests/helpers/fixtures";
import { db, member, meta, runBusiness, RUN_ONLY } from "./helpers";
import type { Actor } from "@/platform/identity/permissions";

/**
 * Tenant isolation and permissions for the agents module (tests first, Run Stage 2, merge rules 1 and 2).
 *
 * Agents hold a business's conversations, customers and (for clinics) patient details, so: one business never sees
 * another's rows; inside a business only the owner (and the system doing scheduled work) reads agent data, never sales
 * or marketing; platform staff read it only during a support session the owner approved; Run must be switched on.
 */

const TABLES = ["agents.hired", "agents.autonomy", "agents.tasks", "agents.handoffs", "agents.evidence", "agents.memory", "agents.consents", "agents.runs", "agents.settings"];
const vec = (i: number) => Array.from({ length: 1024 }, (_, k) => (k === i ? 1 : 0));

let a: { tenantId: string; owner: Actor }, b: { tenantId: string; owner: Actor }, agentA: string, agentB: string;

beforeAll(async () => {
  a = await runBusiness();
  b = await runBusiness();
  const ha = await A.hireAgent(a.owner, meta, {});
  const hb = await A.hireAgent(b.owner, meta, {});
  if (!ha.ok || !hb.ok) throw new Error("hire failed");
  agentA = String(ha.data!.agentId);
  agentB = String(hb.data!.agentId);
  // A task and a hand-off in each business (a send held at Draft goes to Approvals).
  for (const [t, ag] of [[a.tenantId, agentA], [b.tenantId, agentB]]) {
    await A.recordConsent(t, { e164: "+12145550101", channels: ["sms"], source: "Signed intake form" });
    await A.submitTask(t, { agentId: ag, skill: "scheduling", action: "offer_slot", input: {}, confidence: 0.95,
      target: { e164: "+12145550101", country: "US" } });
    await A.startPlanning(t, ag, "daily");
    await withSystem(t, (q) => remember(q, t, { agentId: ag, kind: "business", content: `Prices for ${t}`, source: "owner", confidence: 1, sensitivity: "internal", retainDays: 365, embedding: vec(1) }));
  }
  A.setJobTenantsForTests([a.tenantId, b.tenantId]);
  await A.runAgentJobs(20);
});

describe("one business never sees another's agent data", () => {
  it("returns only the business's own rows from every agents table", async () => {
    for (const t of TABLES) {
      const rows = await withTenant({ tenantId: a.tenantId, userId: a.owner.userId, role: "owner" }, async (q) => (await q.query<{ tenant_id: string }>(`select tenant_id from ${t}`)).rows);
      expect(rows.length, `${t} has rows for the owner`).toBeGreaterThan(0);
      expect(rows.every((r) => r.tenant_id === a.tenantId), `${t} leaked another business`).toBe(true);
    }
  });

  it("refuses writing a row for another business", async () => {
    await expect(withTenant({ tenantId: a.tenantId, userId: a.owner.userId, role: "owner" }, (q) =>
      q.query("insert into agents.memory(tenant_id, kind, content, source, confidence, sensitivity, retain_until) values ($1,'business','x','owner',1,'internal', now() + interval '1 day')", [b.tenantId]))).rejects.toThrow();
  });

  it("can't decide, explain or undo another business's work", async () => {
    const theirs = (await db<{ id: string }>("select id from agents.handoffs where tenant_id = $1 limit 1", [b.tenantId]))[0].id;
    expect(await A.decideHandoff(a.owner, meta, { handoffId: theirs, decision: "approved" })).toMatchObject({ ok: false });
    const task = (await db<{ id: string }>("select id from agents.tasks where tenant_id = $1 limit 1", [b.tenantId]))[0].id;
    expect(await A.explain(a.owner, task)).toMatchObject({ ok: false });
    expect(await A.undo(a.owner, meta, { taskId: task })).toMatchObject({ ok: false });
    expect(await A.setAutonomy(a.owner, meta, { agentId: agentB, action: "scheduling.book", level: 1 })).toMatchObject({ ok: false });
  });

  it("recalls memory from the business's own records only, nearest first", async () => {
    const mine = await withSystem(a.tenantId, (q) => recall(q, a.tenantId, { embedding: vec(1), limit: 10 }));
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((m) => m.content === `Prices for ${a.tenantId}`)).toBe(true);
  });
});

describe("inside a business, only the owner sees agent data", () => {
  it("shows sales and marketing nothing, even reading the tables directly", async () => {
    for (const role of ["sales", "marketing_lead", "marketing_member"] as const) {
      const p = await member(a.tenantId, role, { prove: true, launch: true, run: true });
      for (const t of TABLES) {
        const n = await withTenant({ tenantId: a.tenantId, userId: p.userId, role }, async (q) => (await q.query<{ n: number }>(`select count(*)::int n from ${t}`)).rows[0].n);
        expect(n, `${role} sees ${t}`).toBe(0);
      }
    }
  });

  it("refuses every command to sales and marketing on the server", async () => {
    const rep = await member(a.tenantId, "sales", { prove: true, launch: true, run: true });
    await expect(A.hireAgent(rep, meta, {})).rejects.toBeInstanceOf(ForbiddenError);
    await expect(A.setUnattendedSends(rep, meta, { on: true })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(A.listHandoffs(rep)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(A.pause(rep, meta, {})).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("refuses every command when the business doesn't have Run", async () => {
    const noRun = await runBusiness({ prove: true, launch: true, run: false });
    await expect(A.hireAgent(noRun.owner, meta, {})).rejects.toBeInstanceOf(ForbiddenError);
    await expect(A.listHandoffs(noRun.owner)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("does no scheduled work for a business whose Run was switched off", async () => {
    const c = await runBusiness();
    const h = await A.hireAgent(c.owner, meta, {});
    await db("update identity.tenants set products = $2::jsonb where id = $1", [c.tenantId, JSON.stringify({ ...RUN_ONLY, run: false, launch: true })]);
    const r = await A.submitTask(c.tenantId, { agentId: String(h.ok && h.data!.agentId), skill: "reporting", action: "daily_summary", input: {}, confidence: 1 });
    expect(r).toMatchObject({ ok: false });
  });
});

describe("platform staff", () => {
  it("can't read a business's agent data without a support session the owner approved", async () => {
    const staff = await makeUser(null, "super_admin");
    for (const t of ["agents.tasks", "agents.evidence", "agents.memory", "agents.handoffs"]) {
      const n = await withPlatform({ userId: staff }, async (q) => (await q.query<{ n: number }>(`select count(*)::int n from ${t} where tenant_id = $1`, [a.tenantId])).rows[0].n);
      expect(n, t).toBe(0);
    }
  });

  it("names agents and records BAAs only as the super admin", async () => {
    await expect(A.setAgentName(a.owner, meta, { industry: "Dental", firstName: "Bob" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(A.setProviderCompliance(a.owner, meta, { key: "llm_a", hosting: "outside", baaSigned: true })).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("memory retention", () => {
  it("tags every record and deletes it when its retention ends, and only then", async () => {
    await withSystem(a.tenantId, async (q) => {
      await remember(q, a.tenantId, { agentId: agentA, kind: "working", content: "short-lived", source: "call", confidence: 0.5, sensitivity: "personal", retainDays: 1 });
    });
    await asOwner("update agents.memory set retain_until = now() - interval '1 minute' where content = 'short-lived'");
    const removed = await purgeExpiredMemory();
    expect(removed).toBeGreaterThanOrEqual(1);
    expect((await asOwner("select 1 from agents.memory where content = 'short-lived'")).length).toBe(0);
    expect((await asOwner("select 1 from agents.memory where tenant_id = $1 and kind = 'business'", [a.tenantId])).length).toBe(1);
  });

  it("refuses a memory record without its tags", async () => {
    await expect(withSystem(a.tenantId, (q) => remember(q, a.tenantId, { agentId: agentA, kind: "business", content: "x", source: "", confidence: 2, sensitivity: "internal", retainDays: 1 }))).rejects.toThrow();
  });
});

describe("deletion on request", () => {
  it("forgets the person's consent and clears them from every business's agent tasks; only the platform can run it", async () => {
    const h = hashSubject("phone", "+12145550101");
    await expect(withTenant({ tenantId: a.tenantId, userId: a.owner.userId, role: "owner" }, (q) => eraseAgentSubjects(q, [h]))).rejects.toThrow();
    const staff = await makeUser(null, "super_admin");
    const hit = await withPlatform({ userId: staff }, (q) => eraseAgentSubjects(q, [h]));
    expect(hit.map((x) => x.tenantId).sort()).toEqual([a.tenantId, b.tenantId].sort());
    expect((await asOwner("select 1 from agents.consents where subject_hash = $1", [h])).length).toBe(0);
    expect((await asOwner("select 1 from agents.tasks where target_hashes && $1::text[] or target::text like '%5550101%'", [[h]])).length).toBe(0);
  });
});

it("keeps platform seeding past RLS working (sanity)", async () => {
  expect((await withPlatform(PLATFORM_ACTOR, async (q) => (await q.query("select 1 n")).rows))[0]).toEqual({ n: 1 });
});
