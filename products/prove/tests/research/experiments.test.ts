import { describe, it, expect, beforeAll, afterEach, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import * as Research from "@/products/prove/research";
import { setEngineForTests } from "@/products/prove/research/engine";
import { mockEngine } from "@/products/prove/research/adapters/mock";
import { EngineNotFound, type ResearchEngine } from "@/products/prove/research/contract";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";
import * as Disclaimer from "@/products/prove/disclaimer";

const meta = { ip: "203.0.113.7", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: Research.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const err = <T>(r: Research.Result<T>): string => { if (r.ok) throw new Error("expected a refusal"); return r.error; };
const accept = async (a: Actor) => ok(await Disclaimer.acceptDisclaimer(a, meta, { version: Disclaimer.DISCLAIMER.version, understood: true }));

const INPUT = {
  modelType: "buyer_panel" as const,
  brief: "We sell an AI receptionist that answers missed calls for dental clinics and books appointments straight into their calendar.",
  audience: { description: "Owners and office managers of independent dental clinics", industries: ["Dental clinics"], locations: ["Texas"], jobTitles: ["Practice owner", "Office manager"] },
  inputs: { options: ["$99 a month", "$899 a year"], personaCount: 10, rounds: 2 },
};

let t: string, o: string, owner: Actor, mlead: Actor, rep: Actor, otherOwner: Actor, admin: Actor;
let clock: { t: number };

/** The mock engine on a hand-moved clock, counting every call, so we can prove nothing runs in the request. */
function spy(base: ResearchEngine = mockEngine({ now: () => clock.t })) {
  const calls: string[] = [];
  const e: ResearchEngine & { calls: string[] } = {
    key: base.key, modelTypes: base.modelTypes, calls,
    createExperiment: async (...a) => { calls.push("create"); return base.createExperiment(...a); },
    run: async (r) => { calls.push("run"); return base.run(r); },
    getStatus: async (r) => { calls.push("status"); return base.getStatus(r); },
    getResults: async (r) => { calls.push("results"); return base.getResults(r); },
    cancel: async (r) => { calls.push("cancel"); return base.cancel(r); },
  };
  return e;
}
let engine: ReturnType<typeof spy>;

async function business(label: string) {
  const id = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.accounts(tenant_id) values ($1)", [id]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 100000, 'Test credits', 'opening')", [id]);
  return id;
}
/** The shared research layer's steps before a run: prepare (evidence, personas), approve the focus group, accept the estimate. */
async function ready(actor: Actor, id: string) {
  ok(await Research.prepare(actor, meta, id));
  await Research.runResearchJobs(5);
  ok(await Research.approveFocusGroup(actor, meta, id));
  return accepted(actor, id);
}
async function accepted(actor: Actor, id: string) { return { acceptedEstimateId: ok(await Research.estimateCost(actor, id)).estimateId }; }
async function startRun(actor: Actor, id: string) { return ok(await Research.run(actor, meta, id, await ready(actor, id))); }
async function created(actor: Actor = owner, input: Record<string, unknown> = INPUT) {
  return ok(await Research.createExperiment(actor, meta, input as never)).experimentId;
}
async function finishAll() {
  for (let i = 0; i < 10; i++) {
    const r = await Research.runResearchJobs(20);
    if (!r.done && !r.failed) return;
    clock.t += 60_000;
  }
}

beforeAll(async () => {
  t = await business("Research Co");
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  mlead = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  o = await business("Rival Co");
  otherOwner = { userId: await makeUser(o, "owner"), tenantId: o, role: "owner" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  // Everyone who runs research here has accepted the AI simulation disclaimer; "the disclaimer" below tests without it.
  for (const a of [owner, mlead, otherOwner]) await accept(a);
});
beforeEach(async () => {
  clock = { t: Date.now() };
  engine = spy();
  setEngineForTests(engine);
  Research.setJobTimingForTests({ pollMs: 0, retryMs: 0 });
  Research.setJobTenantsForTests([t, o]);
  // Each test starts with no experiments running, so the per-business limit never carries over.
  // Only this file's businesses: other research test files run at the same time against the same database.
  await db("update research.experiments set status = 'cancelled' where status not in ('draft','preparing','awaiting_approval','complete','failed','cancelled') and tenant_id = any($1::uuid[])", [[t, o]]);
  await db("update research.jobs set status = 'done' where status = 'queued' and tenant_id = any($1::uuid[])", [[t, o]]);
});
afterEach(() => { setEngineForTests(null); Research.setJobTimingForTests(null); Research.setJobTenantsForTests(null); });

describe("the AI simulation disclaimer", () => {
  afterEach(() => Disclaimer.setDisclaimerForTests(null));
  const refusal = <T>(r: Research.Result<T>) => { if (r.ok) throw new Error("expected a refusal"); return r; };

  // Its own business, so these runs don't count toward the main business's hourly limit.
  let dOwner: Actor, dTenant: string;
  beforeAll(async () => {
    dTenant = await business("Disclaimer Co");
    dOwner = { userId: await makeUser(dTenant, "owner"), tenantId: dTenant, role: "owner" };
    await accept(dOwner);
  });

  it("a person who hasn't accepted it can't create or run an experiment, and is told to accept it", async () => {
    const newLead: Actor = { userId: await makeUser(dTenant, "marketing_lead"), tenantId: dTenant, role: "marketing_lead" };
    const r = refusal(await Research.createExperiment(newLead, meta, INPUT));
    expect(r).toMatchObject({ field: "consent" });
    expect(r.error).toMatch(/disclaimer/i);
    const id = await created(dOwner);
    expect(refusal(await Research.prepare(newLead, meta, id))).toMatchObject({ field: "consent" });
    expect(refusal(await Research.run(newLead, meta, id))).toMatchObject({ field: "consent" });
    expect(await db("select status from research.experiments where id = $1", [id])).toEqual([{ status: "draft" }]);
    expect(engine.calls).toEqual([]);
    await accept(newLead);
    Research.setJobTenantsForTests([dTenant]);
    expect((await Research.run(newLead, meta, id, await ready(newLead, id))).ok).toBe(true);
  });

  it("asks again after the wording changes: nothing new runs until the new version is accepted", async () => {
    const id = await created(dOwner);
    Disclaimer.setDisclaimerForTests({ version: Disclaimer.DISCLAIMER.version + 1, fingerprint: "a".repeat(64) });
    expect(refusal(await Research.createExperiment(dOwner, meta, INPUT))).toMatchObject({ field: "consent" });
    expect(refusal(await Research.run(dOwner, meta, id))).toMatchObject({ field: "consent" });
    // Reading what already ran is still allowed.
    expect((await Research.getStatus(dOwner, id)).ok).toBe(true);
  });
});

describe("creating an experiment", () => {
  it("saves a draft for the owner's business, audits it and publishes an event, without touching an engine", async () => {
    const id = await created();
    const s = ok(await Research.getStatus(owner, id));
    expect(s).toMatchObject({ status: "draft", percent: 0, error: null, label: "Not started" });
    expect(engine.calls).toEqual([]);
    const audit = await db<{ action: string; actor_user_id: string; metadata: Record<string, unknown> }>("select action, actor_user_id, metadata from platform.audit_log where target_id = $1", [id]);
    expect(audit).toEqual([expect.objectContaining({ action: "research.experiment_created", actor_user_id: owner.userId })]);
    expect(JSON.stringify(audit[0].metadata)).not.toContain("receptionist"); // the brief stays out of the log
    const ev = await db<{ type: string; tenant_id: string; payload: Record<string, unknown> }>("select type, tenant_id, payload from platform.events_outbox where payload->>'experimentId' = $1", [id]);
    expect(ev).toEqual([{ type: "research.experiment_created", tenant_id: t, payload: { experimentId: id, modelType: "buyer_panel" } }]);
  });

  it("a marketing lead can create one too", async () => {
    expect(ok(await Research.getStatus(mlead, await created(mlead))).status).toBe("draft");
  });

  it.each([
    ["a brief that is too short", { ...INPUT, brief: "Too short" }, /brief needs at least 20/i],
    ["an unknown research model", { ...INPUT, modelType: "crystal_ball" }, /research model/i],
    ["too many personas", { ...INPUT, inputs: { ...INPUT.inputs, personaCount: 5000 } }, /200 personas/i],
    ["an unexpected field", { ...INPUT, tenantId: randomUUID() }, /.+/],
    ["no audience description", { ...INPUT, audience: { description: "" } }, /audience description/i],
  ])("refuses %s with a message the person can act on", async (_l, input, msg) => {
    expect(err(await Research.createExperiment(owner, meta, input as never))).toMatch(msg);
  });

  it(`limits a business to ${Research.HOURLY_LIMIT} new experiments an hour`, async () => {
    const busy = await business("Busy Co");
    const busyOwner: Actor = { userId: await makeUser(busy, "owner"), tenantId: busy, role: "owner" };
    await accept(busyOwner);
    await db(`insert into research.experiments(tenant_id, created_by, model_type, brief, audience)
      select $1, $2, 'buyer_panel', 'A test brief that is long enough', '{}' from generate_series(1, $3)`, [busy, busyOwner.userId, Research.HOURLY_LIMIT]);
    expect(err(await Research.createExperiment(busyOwner, meta, INPUT))).toMatch(/experiments an hour/);
  });

  it("refuses while the account is read-only after an unpaid bill", async () => {
    const ro = await business("Unpaid Co");
    const roOwner: Actor = { userId: await makeUser(ro, "owner"), tenantId: ro, role: "owner" };
    await accept(roOwner);
    await db("update billing.accounts set subscription_status = 'unpaid' where tenant_id = $1", [ro]);
    expect(err(await Research.createExperiment(roOwner, meta, INPUT))).toMatch(/read-only|bill|payment/i);
  });
});

describe("an Idea test through the module", () => {
  const IDEA = {
    modelType: "idea_test" as const,
    brief: "An AI receptionist that answers missed calls for dental clinics and books appointments into their calendar.",
    audience: { description: "Owners and office managers of independent dental clinics", industries: ["Dental clinics"], jobTitles: ["Practice owner", "Office manager"] },
    inputs: {
      problem: "Clinics lose bookings when nobody answers the phone during busy hours.", market: "b2b",
      pricing: { currency: "USD", proposedPrice: 149, model: "subscription_monthly" },
      alternatives: [{ name: "Answering service", kind: "competitor", price: "$250 a month" }], personaCount: 12,
    },
  };

  // Its own business, so these don't count towards the main test business's hourly limit.
  let ideaOwner: Actor, ideaTenant: string;
  beforeAll(async () => {
    ideaTenant = await business("Idea Co");
    ideaOwner = { userId: await makeUser(ideaTenant, "owner"), tenantId: ideaTenant, role: "owner" };
    await accept(ideaOwner);
  });
  beforeEach(() => Research.setJobTenantsForTests([ideaTenant]));

  it("goes through the shared layer: prepared, focus group in threes, estimated, run, with its transcript and price findings", async () => {
    const id = await created(ideaOwner, IDEA);
    const audit = await db<{ metadata: Record<string, unknown> }>("select metadata from platform.audit_log where target_id = $1 and action = 'research.experiment_created'", [id]);
    expect(audit[0].metadata).toEqual({ modelType: "idea_test", personaCount: 12, rounds: 2, market: "b2b", pricePoints: 4, alternatives: 2, features: 0, horizonMonths: 12, competitors: 0 });
    expect(JSON.stringify(audit[0].metadata)).not.toMatch(/149|Answering|receptionist|bookings/);
    ok(await Research.prepare(ideaOwner, meta, id));
    await Research.runResearchJobs(5);
    const group = ok(await Research.focusGroupFor(ideaOwner, id));
    expect(group.personas.length % 3).toBe(0);
    expect(group.limits).toMatchObject({ min: 10, step: 3, maxRounds: 3 });
    ok(await Research.approveFocusGroup(ideaOwner, meta, id));
    ok(await Research.run(ideaOwner, meta, id, await accepted(ideaOwner, id)));
    clock.t += 3_600_000;
    await finishAll();
    const r = ok(await Research.getResults(ideaOwner, id));
    expect(r.runMetadata.modelType).toBe("idea_test");
    expect(r.ideaTest?.pricing.points.map((p) => p.price)).toEqual([89, 149, 209, 299]);
    expect(r.ideaTest?.buyingGroup?.accounts).toBe(group.personas.length / 3);
    expect(r.scores.map((x) => x.label)).toEqual(["$89 a month", "$149 a month", "$209 a month", "$299 a month"]);
    const saved = await db("select count(*)::int n from research.transcripts where experiment_id = $1", [id]);
    expect(saved).toEqual([{ n: 1 }]);
  });

  it("refuses an Idea test without its own inputs, or a B2B panel that isn't in threes", async () => {
    expect(err(await Research.createExperiment(ideaOwner, meta, { ...IDEA, inputs: { options: ["a", "b"] } } as never))).toMatch(/.+/);
    expect(err(await Research.createExperiment(ideaOwner, meta, { ...IDEA, inputs: { ...IDEA.inputs, personaCount: 13 } } as never))).toMatch(/multiple of 3/);
  });
});

describe("permissions (checked on the server)", () => {
  it("a salesperson can't create, run, read, cancel or list research", async () => {
    const id = await created();
    await expect(Research.createExperiment(rep, meta, INPUT)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(Research.run(rep, meta, id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(Research.getStatus(rep, id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(Research.getResults(rep, id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(Research.cancel(rep, meta, id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(Research.listExperiments(rep)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("platform staff can't act inside a business's research, only see run details in the console", async () => {
    const id = await created();
    await expect(Research.createExperiment(admin, meta, INPUT)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(Research.getResults(admin, id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(Research.runDetailsForConsole(owner, id)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("a salesperson's database context sees no research rows at all, even with raw SQL", async () => {
    await created();
    const rows = await withTenant({ tenantId: t, userId: rep.userId, role: "sales" }, (q) => q.query("select id from research.experiments"));
    expect(rows.rowCount).toBe(0);
    await expect(withTenant({ tenantId: t, userId: rep.userId, role: "sales" }, (q) =>
      q.query("insert into research.experiments(tenant_id, created_by, model_type, brief, audience) values ($1,$2,'buyer_panel',$3,'{}')", [t, rep.userId, INPUT.brief]))).rejects.toThrow(/row-level security/);
  });
});

describe("tenant isolation", () => {
  it("another business can't see, run, read or cancel this business's experiment", async () => {
    const id = await created();
    expect(err(await Research.getStatus(otherOwner, id))).toMatch(/doesn.t exist/);
    expect(err(await Research.run(otherOwner, meta, id))).toMatch(/doesn.t exist/);
    expect(err(await Research.getResults(otherOwner, id))).toMatch(/doesn.t exist/);
    expect(err(await Research.cancel(otherOwner, meta, id))).toMatch(/doesn.t exist/);
    expect(ok(await Research.listExperiments(otherOwner)).map((x) => x.id)).not.toContain(id);
    expect(engine.calls).toEqual([]);
  });

  it("the database refuses a job that points at another business's experiment", async () => {
    const theirs = await created(otherOwner);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) =>
      q.query("insert into research.jobs(tenant_id, experiment_id, operation) values ($1, $2, 'start')", [t, theirs]))).rejects.toThrow(/foreign key/);
  });

  it("a malformed id is just not found", async () => {
    expect(err(await Research.getStatus(owner, "not-a-uuid"))).toMatch(/doesn.t exist/);
  });

  it("the engine is always called with the experiment's own business", async () => {
    const seen: string[] = [];
    const base = mockEngine({ now: () => clock.t });
    setEngineForTests({ ...base, createExperiment: async (plan) => { seen.push(plan.tenantId); return base.createExperiment(plan); },
      getStatus: async (r) => { seen.push(r.tenantId); return base.getStatus(r); } });
    const a = await created(), b = await created(otherOwner);
    await startRun(owner, a);
    await startRun(otherOwner, b);
    await Research.runResearchJobs(10);
    expect(new Set(seen)).toEqual(new Set([t, o]));
  });
});

describe("running in the background", () => {
  it("run() only queues: the engine is never called in the request", async () => {
    const id = await created();
    const s = await startRun(owner, id);
    expect(s.status).toBe("queued");
    expect(engine.calls).toEqual([]);
    const jobs = await db<{ operation: string; tenant_id: string }>("select operation, tenant_id from research.jobs where experiment_id = $1 order by id", [id]);
    expect(jobs).toEqual([{ operation: "prepare", tenant_id: t }, { operation: "start", tenant_id: t }]);
    expect((await db("select 1 from platform.audit_log where action = 'research.experiment_run' and target_id = $1", [id])).length).toBe(1);
  });

  it("the job starts the engine, reports each stage with a percent, and stores a valid result", async () => {
    const id = await created();
    await startRun(owner, id);
    await Research.runResearchJobs(1); // start
    expect(engine.calls).toEqual(["create", "run"]);
    const s1 = ok(await Research.getStatus(owner, id));
    expect(s1.status).toBe("individual_evaluation");
    clock.t += 50_000;
    await Research.runResearchJobs(1); // poll
    const s2 = ok(await Research.getStatus(owner, id));
    expect(["individual_evaluation", "group_discussion", "adversarial_review"]).toContain(s2.status);
    expect(s2.percent).toBeGreaterThan(s1.percent);
    clock.t += 120_000;
    await finishAll();
    const done = ok(await Research.getStatus(owner, id));
    expect(done).toMatchObject({ status: "complete", percent: 100, label: "Complete" });
    const r = ok(await Research.getResults(owner, id));
    expect(r.verdict).toBeTruthy();
    expect(r.scores.map((x) => x.label)).toEqual(["$99 a month", "$899 a year"]);
    expect(r.runMetadata).not.toHaveProperty("engine");
    expect(r.runMetadata).not.toHaveProperty("llmModel");
    expect(JSON.stringify(r)).not.toMatch(/\bmock\b|tinytroupe|concordia|mirofish|agentsociety/i);
    expect(ok(await Research.getResults(mlead, id)).verdict).toBe(r.verdict);
    const ev = await db<{ type: string }>("select type from platform.events_outbox where payload->>'experimentId' = $1 order by id", [id]);
    expect(ev.map((e) => e.type)).toEqual(["research.experiment_created", "research.focus_group_proposed", "research.focus_group_approved", "research.experiment_queued",
      "research.prediction_recorded", "research.experiment_completed"]);
  });

  it("the super admin console sees which engine ran it", async () => {
    const id = await created();
    await startRun(owner, id);
    clock.t += 1_000;
    await Research.runResearchJobs(1);
    clock.t += 200_000;
    await finishAll();
    const d = await Research.runDetailsForConsole(admin, id);
    expect(d).toMatchObject({ engine: "mock", status: "complete", runMetadata: expect.objectContaining({ engine: "mock", llmModel: "mock-llm" }) });
  });

  it("results before the run is complete are refused politely", async () => {
    const id = await created();
    expect(err(await Research.getResults(owner, id))).toMatch(/hasn.t finished yet/i);
  });

  it("keeps one poll job per run however many times it checks", async () => {
    const id = await created();
    await startRun(owner, id);
    for (let i = 0; i < 6; i++) { await Research.runResearchJobs(5); clock.t += 15_000; }
    clock.t += 200_000;
    await finishAll();
    const jobs = await db<{ operation: string; status: string }>("select operation, status from research.jobs where experiment_id = $1 order by id", [id]);
    expect(jobs).toEqual([{ operation: "prepare", status: "done" }, { operation: "start", status: "done" }, { operation: "poll", status: "done" }]);
  });

  it("refuses to run an experiment that is already running", async () => {
    const id = await created();
    await startRun(owner, id);
    expect(err(await Research.run(owner, meta, id))).toMatch(/already/i);
  });

  it("allows only a few runs at once per business", async () => {
    for (let i = 0; i < Research.MAX_ACTIVE; i++) await startRun(owner, await created());
    const extra = await created();
    expect(err(await Research.run(owner, meta, extra, await ready(owner, extra)))).toMatch(new RegExp(`${Research.MAX_ACTIVE} research runs`));
  });

  it("never moves backwards when an engine reports an earlier stage", async () => {
    const id = await created();
    let report: { status: "interviews" | "building_personas"; percent: number } = { status: "interviews", percent: 70 };
    const base = mockEngine({ now: () => clock.t });
    setEngineForTests({ ...base, getStatus: async () => report });
    await startRun(owner, id);
    await Research.runResearchJobs(2);
    report = { status: "building_personas", percent: 10 };
    await Research.runResearchJobs(1);
    expect(ok(await Research.getStatus(owner, id))).toMatchObject({ status: "interviews", percent: 70 });
  });

  it("a run can be started again after it failed", async () => {
    const id = await created();
    const base = mockEngine({ now: () => clock.t });
    setEngineForTests({ ...base, getStatus: async () => ({ status: "failed", percent: 40, error: "engine crashed at /srv/secret/path" }) });
    await startRun(owner, id);
    await finishAll();
    setEngineForTests(engine);
    expect(ok(await Research.run(owner, meta, id, await accepted(owner, id))).status).toBe("queued");
    clock.t += 1_000;
    await Research.runResearchJobs(1);
    clock.t += 200_000;
    await finishAll();
    expect(ok(await Research.getStatus(owner, id)).status).toBe("complete");
  });
});

describe("failures", () => {
  it("an engine that reports failure ends the run with a plain message, never the engine's own text", async () => {
    const id = await created();
    const base = mockEngine({ now: () => clock.t });
    setEngineForTests({ ...base, getStatus: async () => ({ status: "failed", percent: 40, error: "Zep key missing at /srv/secret/path" }) });
    await startRun(owner, id);
    await finishAll();
    const s = ok(await Research.getStatus(owner, id));
    expect(s.status).toBe("failed");
    expect(s.error).toMatch(/couldn.t finish/i);
    expect(s.error).not.toMatch(/zep|secret/i);
    const ev = await db<{ type: string }>("select type from platform.events_outbox where payload->>'experimentId' = $1 order by id", [id]);
    expect(ev.at(-1)!.type).toBe("research.experiment_failed");
  });

  it("an engine that keeps throwing is retried, then the run fails", async () => {
    const id = await created();
    let tries = 0;
    const base = mockEngine({ now: () => clock.t });
    setEngineForTests({ ...base, createExperiment: async () => { tries++; throw new Error("connect ECONNREFUSED 127.0.0.1:8001"); } });
    await startRun(owner, id);
    await finishAll();
    expect(tries).toBe(Research.MAX_ATTEMPTS);
    const s = ok(await Research.getStatus(owner, id));
    expect(s.status).toBe("failed");
    expect(s.error).not.toMatch(/ECONNREFUSED|127\.0\.0\.1/);
  });

  it("a result that isn't a valid ResearchResult is never stored", async () => {
    const id = await created();
    const base = mockEngine({ now: () => clock.t });
    setEngineForTests({ ...base, getStatus: async () => ({ status: "complete", percent: 100 }), getResults: async () => ({ verdict: "Great. Buy it." }) as never });
    await startRun(owner, id);
    await finishAll();
    expect(ok(await Research.getStatus(owner, id)).status).toBe("failed");
    expect((await db<{ result: unknown }>("select result from research.experiments where id = $1", [id]))[0].result).toBeNull();
  });

  it("an engine that has lost the run ends it as failed straight away", async () => {
    const id = await created();
    const base = mockEngine({ now: () => clock.t });
    let polls = 0;
    setEngineForTests({ ...base, getStatus: async () => { polls++; throw new EngineNotFound(); } });
    await startRun(owner, id);
    await finishAll();
    expect(polls).toBe(1);
    expect(ok(await Research.getStatus(owner, id)).status).toBe("failed");
  });

  it("a run that takes too long is stopped on the engine and failed", async () => {
    const id = await created();
    const base = mockEngine({ now: () => clock.t });
    const stopped: string[] = [];
    setEngineForTests({ ...base, getStatus: async () => ({ status: "interviews", percent: 60 }), cancel: async (r) => { stopped.push(r.experimentId); } });
    await startRun(owner, id);
    await Research.runResearchJobs(1);
    await db("update research.experiments set started_at = now() - interval '1 day' where id = $1", [id]);
    await Research.runResearchJobs(1);
    expect(ok(await Research.getStatus(owner, id))).toMatchObject({ status: "failed", error: expect.stringMatching(/too long/i) });
    expect(stopped.length).toBe(1);
  });
});

describe("cancelling", () => {
  it("cancelling a queued run means the engine is never started", async () => {
    const id = await created();
    await startRun(owner, id);
    expect(ok(await Research.cancel(owner, meta, id)).status).toBe("cancelled");
    await finishAll();
    expect(engine.calls).not.toContain("create");
    expect((await db("select 1 from platform.audit_log where action = 'research.experiment_cancelled' and target_id = $1", [id])).length).toBe(1);
  });

  it("cancelling a running run tells the engine to stop, in the background", async () => {
    const id = await created();
    await startRun(owner, id);
    await Research.runResearchJobs(1);
    engine.calls.length = 0;
    expect(ok(await Research.cancel(owner, meta, id)).status).toBe("cancelled");
    expect(engine.calls).toEqual([]);
    await finishAll();
    expect(engine.calls).toContain("cancel");
    expect(engine.calls).not.toContain("results");
    expect(ok(await Research.getStatus(owner, id)).status).toBe("cancelled");
  });

  it("a finished run can't be cancelled", async () => {
    const id = await created();
    await startRun(owner, id);
    await Research.runResearchJobs(1);
    clock.t += 200_000;
    await finishAll();
    expect(err(await Research.cancel(owner, meta, id))).toMatch(/already finished/i);
  });
});

describe("listing and the buyer profile hand-off", () => {
  it("lists the business's experiments, newest first, without briefs from elsewhere", async () => {
    const a = await created(), b = await created(mlead);
    const list = ok(await Research.listExperiments(owner));
    expect(list.slice(0, 2).map((x) => x.id)).toEqual([b, a]);
    expect(list[0]).toMatchObject({ modelType: "buyer_panel", modelName: "Buyer panel", status: "draft" });
  });

  it("gives another module the buyer profile of a complete experiment, inside its own business transaction", async () => {
    const id = await created();
    await startRun(owner, id);
    await Research.runResearchJobs(1);
    clock.t += 200_000;
    await finishAll();
    const p = await withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => Research.buyerProfileFor(q, id));
    expect(p).toMatchObject({ industries: ["Dental clinics"], locations: ["Texas"], jobTitles: ["Practice owner", "Office manager"] });
    expect(await withTenant({ tenantId: o, userId: otherOwner.userId, role: "owner" }, (q) => Research.buyerProfileFor(q, id))).toBeNull();
  });
});
