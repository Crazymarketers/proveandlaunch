import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import * as Research from "@/products/prove/research";
import * as Console from "@/products/prove/research/console";
import * as Sales from "@/products/launch/sales";
import * as Disclaimer from "@/products/prove/disclaimer";
import { RESEARCH_MODELS } from "@/products/prove/research/models";
import { setEngineForTests } from "@/products/prove/research/engine";
import { mockEngine } from "@/products/prove/research/adapters/mock";
import type { ResearchEngine } from "@/products/prove/research/contract";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { dispatchEvents } from "@/shared/events/consume";
import { withPlatform } from "@/shared/db/tenant";
import { runToComplete } from "../../../../tests/helpers/research";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser, seedPriceBook } from "../../../../tests/helpers/fixtures";

/**
 * The research screens: who can reach what (403 on the server for everyone else), and one business never seeing
 * another's experiments, through every function the screens call.
 */
const meta = { ip: "203.0.113.11", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: { ok: true; data: T } | { ok: false; error: string }): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const err = (r: { ok: boolean; error?: string }): string => { if (r.ok) throw new Error("expected a refusal"); return r.error!; };

const INPUT = {
  modelType: "buyer_panel" as const,
  brief: "We sell an AI receptionist that answers missed calls for dental clinics and books appointments straight into their calendar.",
  audience: { description: "Owners and office managers of independent dental clinics", industries: ["Dental clinics"], locations: ["Texas"], jobTitles: ["Owner", "Practice manager"], companySizes: ["11-50"] },
  inputs: { options: ["$99 a month", "$899 a year"], segments: ["Dental clinics 11–50 staff"], personaCount: 10, rounds: 2 },
};

/** An Ad test with n text ads. */
const AD_INPUT = (n: number) => ({
  modelType: "ad_test" as const, brief: INPUT.brief, audience: INPUT.audience,
  inputs: { goal: "clicks" as const, ads: Array.from({ length: n }, (_, k) => ({ id: `ad-${k + 1}`, name: `Ad ${k + 1}`, format: "text" as const, headline: `Never miss a patient call, take ${k + 1}` })) },
});

let t: string, o: string;
let owner: Actor, lead: Actor, member: Actor, rep: Actor, otherLead: Actor, otherOwner: Actor, admin: Actor;
let clock: { t: number };

async function business(label: string, plan = "growth") {
  const id = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  await db("update identity.tenants set plan_key = $2 where id = $1", [id, plan]);
  await db("insert into billing.accounts(tenant_id) values ($1)", [id]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason) values ($1, 100000, 'seed')", [id]);
  return id;
}
async function drain() { for (let i = 0; i < 20; i++) { const r = await dispatchEvents(500); if (!r.applied && !r.failed) return; } }
async function runAll() {
  for (let i = 0; i < 10; i++) { const r = await Research.runResearchJobs(20); if (!r.done && !r.failed) return; clock.t += 60_000; }
}
/** Prepared, focus group approved, estimate accepted and queued: the way the wizard gets an experiment running. */
async function queued(actor: Actor = lead) {
  const id = ok(await Research.createExperiment(actor, meta, INPUT)).experimentId;
  Research.setJobTenantsForTests([actor.tenantId!]);
  try {
    ok(await Research.prepare(actor, meta, id));
    await Research.runResearchJobs(5);
    ok(await Research.approveFocusGroup(actor, meta, id));
    ok(await Research.run(actor, meta, id, { acceptedEstimateId: ok(await Research.estimateCost(actor, id)).estimateId }));
  } finally { Research.setJobTenantsForTests(null); }
  return id;
}
async function completed(actor: Actor = lead, input: Record<string, unknown> = INPUT) {
  const id = ok(await Research.createExperiment(actor, meta, input as never)).experimentId;
  await runToComplete(actor, meta, id, clock, actor.role === "marketing_member" ? lead : actor);
  expect(ok(await Research.getStatus(actor, id)).status).toBe("complete");
  return id;
}
const failing = (): ResearchEngine => {
  const base = mockEngine({ now: () => clock.t });
  return { ...base, getStatus: async () => ({ status: "failed", percent: 10, error: "boom" }) } as ResearchEngine;
};

beforeAll(async () => {
  await seedPriceBook();
  t = await business("Screens Co");
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  lead = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  member = { userId: await makeUser(t, "marketing_member"), tenantId: t, role: "marketing_member" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  o = await business("Other Screens Co");
  otherOwner = { userId: await makeUser(o, "owner"), tenantId: o, role: "owner" };
  otherLead = { userId: await makeUser(o, "marketing_lead"), tenantId: o, role: "marketing_lead" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  for (const a of [owner, lead, member, otherOwner, otherLead]) ok(await Disclaimer.acceptDisclaimer(a, meta, { version: Disclaimer.DISCLAIMER.version, understood: true }));
});
beforeEach(async () => {
  clock = { t: Date.now() };
  setEngineForTests(mockEngine({ now: () => clock.t }));
  Research.setJobTimingForTests({ pollMs: 0, retryMs: 0 });
  await db("update research.experiments set status = 'cancelled' where status not in ('draft','complete','failed','cancelled')");
  await db("update research.jobs set status = 'done' where status = 'queued'");
  await db("update research.engines set enabled = true, disabled_reason = null");
  await asOwner("delete from research.plan_limits");
  await asOwner("delete from admin.platform_settings where key = 'research'");
});
afterEach(() => { setEngineForTests(null); Research.setJobTimingForTests(null); });

// ---------- The four models ----------

describe("the research models", () => {
  it("are Ad, Idea, Reaction and Market, each with its one plain question and no engine name", () => {
    expect(RESEARCH_MODELS.map((m) => m.modelType)).toEqual(["ad_test", "idea_test", "reaction", "market"]);
    expect(RESEARCH_MODELS.map((m) => [m.name, m.question])).toEqual([
      ["Ad", "What should we say?"], ["Idea", "What should we build?"], ["Reaction", "What happens if we act?"], ["Market", "Where should we grow?"],
    ]);
    const shown = JSON.stringify(RESEARCH_MODELS.map(({ name, question, description }) => ({ name, question, description }))).toLowerCase();
    for (const engine of ["tinytroupe", "concordia", "mirofish", "agentsociety", "mock"]) expect(shown).not.toContain(engine);
  });
});

// ---------- 403 on the server, per role ----------

describe("who can reach the research workspace", () => {
  it("owner, marketing lead and marketing member can use every workspace function", async () => {
    for (const a of [owner, lead, member]) {
      const id = await completed(a);
      expect(ok(await Research.library(a, {})).some((e) => e.id === id)).toBe(true);
      expect(ok(await Research.progress(a, id)).resultsReady).toBe(true);
      expect(ok(await Research.workspaceLimits(a)).maxPersonas).toBeGreaterThan(0);
      expect(ok(await Research.compare(a, [id, await completed(a)])).length).toBe(2);
    }
  });

  it("a salesperson is refused (403) by every research function, and by row-level security", async () => {
    const id = await completed();
    const calls: (() => Promise<unknown>)[] = [
      () => Research.createExperiment(rep, meta, INPUT), () => Research.run(rep, meta, id), () => Research.cancel(rep, meta, id),
      () => Research.getStatus(rep, id), () => Research.getResults(rep, id), () => Research.listExperiments(rep),
      () => Research.library(rep, {}), () => Research.progress(rep, id), () => Research.compare(rep, [id, id]),
      () => Research.workspaceLimits(rep), () => Research.ownerOverview(rep), () => Research.sendBuyerProfile(rep, meta, id),
    ];
    for (const c of calls) await expect(c()).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("the super admin can't open a business's experiments from the workspace either (no support access)", async () => {
    const id = await completed();
    for (const c of [() => Research.library(admin, {}), () => Research.progress(admin, id), () => Research.compare(admin, [id, id]), () => Research.getResults(admin, id)])
      await expect(c()).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("only the owner sees the research overview", async () => {
    const v = ok(await Research.ownerOverview(owner));
    expect(v.experimentsAllTime).toBeGreaterThan(0);
    // Another business's owner sees only their own counts.
    expect(ok(await Research.ownerOverview(otherOwner)).recent.map((e) => e.id)).not.toEqual(expect.arrayContaining(v.recent.map((e) => e.id).slice(0, 1)));
    for (const a of [lead, rep, admin]) await expect(Research.ownerOverview(a)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("who can reach the research console", () => {
  it("only the super admin can read or change engines, usage and plan limits", async () => {
    expect((await Console.engines(admin)).length).toBeGreaterThan(0);
    for (const a of [owner, lead, rep]) {
      const calls: (() => Promise<unknown>)[] = [
        () => Console.engines(a), () => Console.setEngineEnabled(a, meta, { key: "mock", enabled: false, reason: "Testing a pause" }),
        () => Console.rollbackEngine(a, meta, { key: "mock", reason: "Testing a rollback" }), () => Console.usageByBusiness(a, {}),
        () => Console.planLimits(a), () => Console.setPlanLimits(a, meta, { planKey: "growth", maxExperimentsMonth: 1, maxPersonas: 10, maxRounds: 1, maxAdsPerTest: 2 }),
      ];
      for (const c of calls) await expect(c()).rejects.toBeInstanceOf(ForbiddenError);
    }
  });
});

// ---------- One business never sees another's ----------

describe("tenant isolation", () => {
  it("a marketing lead in one business never sees another business's experiments, in any screen function", async () => {
    const theirs = await completed(otherLead);
    const mine = await completed(lead);
    expect(ok(await Research.library(lead, {})).map((e) => e.id)).not.toContain(theirs);
    expect(ok(await Research.library(lead, { search: "receptionist" })).map((e) => e.id)).not.toContain(theirs);
    expect(err(await Research.progress(lead, theirs))).toMatch(/doesn’t exist/);
    expect(err(await Research.getResults(lead, theirs))).toMatch(/doesn’t exist/);
    expect(err(await Research.compare(lead, [mine, theirs]))).toMatch(/doesn’t exist/);
    expect(err(await Research.cancel(lead, meta, theirs))).toMatch(/doesn’t exist/);
    // And the other way round.
    expect(ok(await Research.library(otherLead, {})).map((e) => e.id)).not.toContain(mine);
  });

  it("row-level security hides the other business's experiments even to a raw query in a marketing lead’s transaction", async () => {
    const theirs = await completed(otherLead);
    const { withTenant } = await import("@/shared/db/tenant");
    const seen = await withTenant({ tenantId: t, userId: lead.userId, role: "marketing_lead" }, async (q) => (await q.query("select id from research.experiments where id = $1", [theirs])).rowCount);
    expect(seen).toBe(0);
  });

  it("usage by business keeps each business's numbers on its own row", async () => {
    await completed(lead); await completed(otherLead);
    const rows = await Console.usageByBusiness(admin, {});
    const a = rows.find((r) => r.tenantId === t)!, b = rows.find((r) => r.tenantId === o)!;
    expect(a.experiments).toBeGreaterThan(0);
    expect(b.experiments).toBeGreaterThan(0);
    expect(a.name).not.toBe(b.name);
  });
});

// ---------- Workspace behaviour ----------

describe("library, compare and progress", () => {
  it("library searches the brief and filters by model and status", async () => {
    const id = await completed(lead, { ...INPUT, brief: "A brand new walnut furniture subscription for small offices in Leeds, delivered monthly." });
    const draft = ok(await Research.createExperiment(lead, meta, AD_INPUT(2))).experimentId;
    expect(ok(await Research.library(lead, { search: "walnut" })).map((e) => e.id)).toEqual([id]);
    expect(ok(await Research.library(lead, { model: "ad" })).map((e) => e.id)).toContain(draft);
    expect(ok(await Research.library(lead, { model: "ad" })).map((e) => e.id)).not.toContain(id);
    expect(ok(await Research.library(lead, { status: "draft" })).every((e) => e.status === "draft")).toBe(true);
    // Search text is a plain filter, not SQL.
    expect(ok(await Research.library(lead, { search: "%' or 1=1 --" }))).toEqual([]);
  });

  it("compare takes two or three finished experiments and shows the same fields for each, without engine details", async () => {
    const a = await completed(), b = await completed();
    const rows = ok(await Research.compare(lead, [a, b]));
    expect(rows.map((r) => r.id)).toEqual([a, b]);
    for (const r of rows) {
      expect(r.verdict).toBeTruthy();
      expect(["low", "medium", "high"]).toContain(r.confidence);
      expect(r).not.toHaveProperty("engine");
    }
    expect(JSON.stringify(rows)).not.toMatch(/mock|engineCommit|llmModel|amountCents/);
    expect(err(await Research.compare(lead, [a]))).toMatch(/two or three/);
    expect(err(await Research.compare(lead, [a, b, a, b]))).toMatch(/two or three/);
    const draft = ok(await Research.createExperiment(lead, meta, INPUT)).experimentId;
    expect(err(await Research.compare(lead, [a, draft]))).toMatch(/finished/);
  });

  it("progress lists every protocol stage and marks done, current and next", async () => {
    const id = await queued();
    await Research.runResearchJobs(1); // start: building personas
    const p = ok(await Research.progress(lead, id));
    expect(p.stages.map((s) => s.label)).toEqual(["Building personas", "Individual evaluation", "Group discussion", "Adversarial review", "Interviews", "Synthesising"]);
    const now = p.stages.findIndex((s) => s.state === "now");
    expect(now).toBeGreaterThanOrEqual(0);
    expect(p.stages.slice(0, now).every((s) => s.state === "done")).toBe(true);
    expect(p.stages.slice(now + 1).every((s) => s.state === "next")).toBe(true);
    expect(p.resultsReady).toBe(false);
    await runAll();
    const done = ok(await Research.progress(lead, id));
    expect(done.stages.every((s) => s.state === "done")).toBe(true);
    expect(done.resultsReady).toBe(true);
  });
});

// ---------- Engines: on/off, rollback, failure alerts ----------

describe("engines", () => {
  it("shows each engine's status, pinned version, queue, run time, failure rate and cost per run", async () => {
    await completed();
    const rows = await Console.engines(admin);
    const mock = rows.find((r) => r.key === "mock")!;
    expect(mock).toMatchObject({ enabled: true, health: { state: "ok" } });
    expect(mock.models.length).toBe(5); // every model runs on the demo engine until its service is configured
    expect(mock.runs30d).toBeGreaterThan(0);
    expect(mock.failureRate).toBeGreaterThanOrEqual(0);
    expect(typeof mock.avgRunMs).toBe("number");
    expect(typeof mock.costPerRunCents).toBe("number");
    expect(typeof mock.queue).toBe("number");
    const real = rows.find((r) => r.key === "concordia")!;
    expect(real.health.state).toBe("not_connected");
  });

  it("turning an engine off stops new runs of its models with a plain message, and is audited; on again lets them run", async () => {
    ok(await Console.setEngineEnabled(admin, meta, { key: "mock", enabled: false, reason: "Bad results after upgrade" }));
    const msg = err(await Research.createExperiment(lead, meta, INPUT));
    expect(msg).toMatch(/paused/i);
    expect(msg.toLowerCase()).not.toContain("mock");
    const audits = await db("select action from platform.audit_log where action = 'research.engine_disabled' order by at desc limit 1");
    expect(audits.length).toBe(1);
    ok(await Console.setEngineEnabled(admin, meta, { key: "mock", enabled: true, reason: "Fixed and checked" }));
    await completed();
  });

  it("a draft made before the pause can't be run while its engine is off", async () => {
    const id = ok(await Research.createExperiment(lead, meta, INPUT)).experimentId;
    ok(await Console.setEngineEnabled(admin, meta, { key: "mock", enabled: false, reason: "Bad results after upgrade" }));
    expect(err(await Research.run(lead, meta, id))).toMatch(/paused/i);
  });

  it("needs a reason to turn an engine off and refuses unknown engines", async () => {
    expect(err(await Console.setEngineEnabled(admin, meta, { key: "mock", enabled: false, reason: "" }))).toMatch(/reason/i);
    expect(err(await Console.setEngineEnabled(admin, meta, { key: "nope", enabled: false, reason: "Testing a pause" }))).toMatch(/engine/i);
  });

  it("rolls back to the previous pinned version, audited, and only when there is one", async () => {
    await db("update research.engines set pinned_version = 'v0.7.0', previous_version = 'v0.6.2' where key = 'tinytroupe'");
    ok(await Console.rollbackEngine(admin, meta, { key: "tinytroupe", reason: "Accuracy dropped on v0.7.0" }));
    const row = (await Console.engines(admin)).find((r) => r.key === "tinytroupe")!;
    expect(row.pinnedVersion).toBe("v0.6.2");
    expect(row.previousVersion).toBe("v0.7.0");
    expect((await db("select 1 from platform.audit_log where action = 'research.engine_rolled_back'")).length).toBeGreaterThan(0);
    await db("update research.engines set previous_version = null where key = 'tinytroupe'");
    expect(err(await Console.rollbackEngine(admin, meta, { key: "tinytroupe", reason: "Accuracy dropped again" }))).toMatch(/previous/i);
  });

  it("a failed run raises one super admin alert for that engine, with no business content in it", async () => {
    await asOwner("delete from admin.security_alerts where kind = 'research_failure'");
    setEngineForTests(failing());
    for (let i = 0; i < 2; i++) {
      const id = await queued();
      await runAll();
      expect(ok(await Research.getStatus(lead, id)).status).toBe("failed");
    }
    const alerts = await db<{ summary: string; detail: Record<string, unknown> }>("select summary, detail from admin.security_alerts where kind = 'research_failure'");
    expect(alerts.length).toBe(1);
    expect(JSON.stringify(alerts)).not.toContain("receptionist");
  });
});

// ---------- Plan limits ----------

describe("plan limits", () => {
  it("the super admin sets them per plan; experiments per month is enforced and the rest reach the workspace", async () => {
    ok(await Console.setPlanLimits(admin, meta, { planKey: "growth", maxExperimentsMonth: 1000, maxPersonas: 40, maxRounds: 3, maxAdsPerTest: 4 }));
    const l = ok(await Research.workspaceLimits(lead));
    expect(l).toMatchObject({ maxPersonas: 40, maxRounds: 3, maxAdsPerTest: 4, maxExperimentsMonth: 1000 });
    const used = l.usedThisMonth;
    ok(await Console.setPlanLimits(admin, meta, { planKey: "growth", maxExperimentsMonth: used, maxPersonas: 40, maxRounds: 3, maxAdsPerTest: 4 }));
    expect(err(await Research.createExperiment(lead, meta, INPUT))).toMatch(/this month/);
    expect((await Console.planLimits(admin)).find((p) => p.planKey === "growth")!.maxExperimentsMonth).toBe(used);
  });

  it("ads per Ad test are checked when an experiment is saved; focus group size and rounds go to the shared layer's plan caps", async () => {
    ok(await Console.setPlanLimits(admin, meta, { planKey: "growth", maxExperimentsMonth: 1000, maxPersonas: 10, maxRounds: 2, maxAdsPerTest: 2 }));
    // The layer enforces these at approval and estimate (products/prove/tests/research/layer.test.ts); the console writes them there.
    const caps = (await db<{ value: { planCaps: Record<string, unknown> } }>("select value from admin.platform_settings where key = 'research'"))[0].value.planCaps;
    expect(caps.growth).toEqual({ maxPersonas: 10, maxRounds: 2 });
    expect((await db("select 1 from platform.audit_log where action = 'research.settings_changed'")).length).toBeGreaterThan(0);
    expect(err(await Research.createExperiment(lead, meta, AD_INPUT(3)))).toMatch(/2 ads/);
    ok(await Research.createExperiment(lead, meta, AD_INPUT(2)));
    // Ads per test applies to the Ad model only.
    ok(await Research.createExperiment(lead, meta, { ...INPUT, inputs: { ...INPUT.inputs, options: ["$49", "$99", "$149"] } }));
  });

  it("rejects limits outside sensible bounds", async () => {
    expect(err(await Console.setPlanLimits(admin, meta, { planKey: "growth", maxExperimentsMonth: -1, maxPersonas: 40, maxRounds: 3, maxAdsPerTest: 4 }))).toBeTruthy();
    expect(err(await Console.setPlanLimits(admin, meta, { planKey: "nope", maxExperimentsMonth: 5, maxPersonas: 40, maxRounds: 3, maxAdsPerTest: 4 }))).toMatch(/plan/i);
  });
});

// ---------- Sales: playbook panel ----------

describe("sales playbook panel", () => {
  it("shows approved playbooks with buyer profile, objections and messaging to sales, never drafts or research data", async () => {
    const id = await completed();
    ok(await Research.sendBuyerProfile(lead, meta, id));
    await drain();
    const l = ok(await Sales.pendingResearchLists(lead)).find((p) => p.experimentId === id)!;
    expect(ok(await Sales.playbookPanel(rep, {})).map((p) => p.listId)).not.toContain(l.listId);
    ok(await Sales.approveResearchList(lead, meta, l.listId));
    const panel = ok(await Sales.playbookPanel(rep, { listId: l.listId }));
    expect(panel.length).toBe(1);
    expect(panel[0].buyerProfile.jobTitles.length).toBeGreaterThan(0);
    expect(panel[0].objections.length).toBeGreaterThan(0);
    expect(JSON.stringify(panel)).not.toMatch(/experiment|modelType|confidence|score/i);
  });

  it("other businesses' playbooks never show", async () => {
    const id = await completed(otherLead);
    ok(await Research.sendBuyerProfile(otherLead, meta, id));
    await drain();
    const l = ok(await Sales.pendingResearchLists(otherLead)).find((p) => p.experimentId === id)!;
    ok(await Sales.approveResearchList(otherLead, meta, l.listId));
    expect(ok(await Sales.playbookPanel(rep, {})).map((p) => p.listId)).not.toContain(l.listId);
    expect(ok(await Sales.playbookPanel(rep, { listId: l.listId }))).toEqual([]);
  });
});

// ---------- Navigation ----------

describe("navigation", () => {
  it("the sales app has no research navigation at all", async () => {
    const { businessMenu } = await import("@/components/menu/business-menu");
    const menu = businessMenu({ userId: "u", tenantId: "t", role: "sales", products: { prove: true, launch: true, run: true, sms: true } });
    expect(JSON.stringify(menu)).not.toMatch(/research|\/marketing|experiment|persona|learning/i);
    // And no sales page links into the research workspace.
    const { execSync } = await import("node:child_process");
    expect(execSync("grep -rlE '/marketing/|/app/research|/console/research' app/sales components/sales || true").toString().trim()).toBe("");
  });

  it("the owner and the super admin console each get Prove (research)", async () => {
    // Research shows in the owner's menu when Prove is on (product switches, migration 0068).
    const { businessMenu } = await import("@/components/menu/business-menu");
    const { consoleMenu } = await import("@/components/menu/console-menu");
    const labels = (prove: boolean) => businessMenu({ userId: "u", tenantId: "t", role: "owner", products: { prove, launch: true, run: false } }).map((x) => x.label);
    expect(labels(true)).toContain("Prove");
    expect(labels(false)).not.toContain("Prove");
    expect(consoleMenu({ userId: "u", tenantId: null, role: "super_admin" }).find((x) => x.key === "prove")?.items[0]).toMatchObject({ href: "/console/research", label: "Research engines" });
  });
});
