/**
 * Trying again after something went wrong (five-product review, 23 Dec 2026): an experiment stopped or failed before it
 * ran can be prepared again, credits for work that didn't happen come back, every way of starting an experiment obeys the
 * same limits, and a background job that keeps being cut off is given up on instead of repeating for ever.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import * as Research from "@/products/prove/research";
import * as Outcomes from "@/products/prove/research/outcomes";
import * as Reruns from "@/products/prove/research/reruns";
import * as Chat from "@/products/prove/research/chat";
import { setEngineForTests } from "@/products/prove/research/engine";
import { mockEngine } from "@/products/prove/research/adapters/mock";
import { setEvidenceSourcesForTests } from "@/products/prove/research/evidence";
import type { ResearchEngine } from "@/products/prove/research/contract";
import { setResearchSettings } from "@/platform/admin/commands";
import { DEFAULT_RESEARCH_SETTINGS } from "@/platform/admin/research-settings";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, acceptDisclaimer, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";
import { runToComplete } from "../../../../tests/helpers/research";

const meta = { ip: "203.0.113.31", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: { ok: true; data: T } | { ok: false; error: string }): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const err = (r: { ok: boolean; error?: string }): string => { if (r.ok) throw new Error("expected a refusal"); return r.error!; };

const INPUT = {
  modelType: "buyer_panel" as const,
  brief: "We sell an AI receptionist that answers missed calls for dental clinics and books appointments straight into their calendar.",
  audience: { description: "Owners and office managers of independent dental clinics", industries: ["Dental clinics"], locations: ["Texas"], jobTitles: ["Practice owner"] },
  inputs: { options: ["$99 a month", "$899 a year"], personaCount: 6, rounds: 2 },
};
const FEE = 7;

let t: string, lead: Actor, owner: Actor, admin: Actor;
let clock: { t: number };
let engine: ResearchEngine;

const balance = async () => (await db<{ b: number }>("select coalesce(sum(delta),0)::int b from billing.credit_ledger where tenant_id = $1", [t]))[0].b;
const statusOf = async (id: string) => ok(await Research.getStatus(lead, id)).status;
const created = async () => ok(await Research.createExperiment(lead, meta, INPUT as never)).experimentId;
async function drain() {
  Research.setJobTenantsForTests([t]);
  try { for (let i = 0; i < 12; i++) { const r = await Research.runResearchJobs(30); if (!r.done && !r.failed) return; clock.t += 200_000; } }
  finally { Research.setJobTenantsForTests(null); }
}
async function finished() {
  const id = await created();
  await runToComplete(lead, meta, id, clock);
  expect(await statusOf(id)).toBe("complete");
  return id;
}
/** Runs `fn` with a prepare fee switched on, then puts the platform's settings back. */
async function withFee(fn: () => Promise<void>, fee = FEE) {
  ok(await setResearchSettings(admin, meta, { prepareFeeCredits: fee }) as never);
  try { await fn(); } finally { await setResearchSettings(admin, meta, DEFAULT_RESEARCH_SETTINGS); }
}
/** Sets how many experiments a month this business's plan includes. */
async function planAllows(n: number) {
  await db(`insert into research.plan_limits(plan_key, max_experiments_month, max_ads_per_test) select plan_key, $2, 6 from identity.tenants where id = $1
    on conflict (plan_key) do update set max_experiments_month = excluded.max_experiments_month`, [t, n]);
}
/** Makes every prepare job for this business be cut off on its last try. */
const cutOff = (id: string) => db("update research.jobs set status = 'running', attempts = max_attempts, started_at = now() - interval '6 minutes' where experiment_id = $1 and status = 'queued'", [id]);

beforeAll(async () => {
  t = await makeTenant(`Recovery Co ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.accounts(tenant_id) values ($1)", [t]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 1000000, 'Test credits', 'opening')", [t]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  lead = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  await acceptDisclaimer(owner, lead);
});
beforeEach(async () => {
  clock = { t: Date.now() };
  engine = mockEngine({ now: () => clock.t, seed: 7 });
  setEngineForTests(engine);
  Research.setJobTimingForTests({ pollMs: 0, retryMs: 0 });
  await db("update research.experiments set status = 'cancelled' where tenant_id = $1 and status not in ('draft','complete','failed','cancelled')", [t]);
  await db("update research.jobs set status = 'done' where tenant_id = $1 and status in ('queued','running')", [t]);
});
afterEach(async () => {
  setEngineForTests(null); Research.setJobTimingForTests(null);
  await db("update research.engines set enabled = true, disabled_reason = null");
  await planAllows(1000);
});

describe("preparing again", () => {
  it("an experiment stopped while its focus group was being built can be built again", async () => {
    const id = await created();
    ok(await Research.prepare(lead, meta, id));
    ok(await Research.cancel(lead, meta, id));
    ok(await Research.prepare(lead, meta, id));
    await drain();
    expect(await statusOf(id)).toBe("awaiting_approval");
    // It isn't over any more, so it has no finish date.
    expect((await db<{ f: Date | null }>("select finished_at f from research.experiments where id = $1", [id]))[0].f).toBeNull();
  });

  it("a run stopped after it was queued is run again, not prepared again", async () => {
    const id = await created();
    ok(await Research.prepare(lead, meta, id));
    await drain();
    ok(await Research.approveFocusGroup(lead, meta, id));
    ok(await Research.run(lead, meta, id, { acceptedEstimateId: ok(await Research.estimateCost(lead, id)).estimateId }));
    ok(await Research.cancel(lead, meta, id));
    expect(err(await Research.prepare(lead, meta, id))).toMatch(/already been run/);
    ok(await Research.run(lead, meta, id, { acceptedEstimateId: ok(await Research.estimateCost(lead, id)).estimateId }));
  });

  it("gives the prepare fee back when building is stopped or fails, and charges it once for the try that works", async () => {
    await withFee(async () => {
      const before = await balance();
      const id = await created();
      ok(await Research.prepare(lead, meta, id));
      expect(await balance()).toBe(before - FEE);
      ok(await Research.cancel(lead, meta, id));
      expect(await balance()).toBe(before);

      ok(await Research.prepare(lead, meta, id));
      await cutOff(id);
      await drain();
      expect(await statusOf(id)).toBe("failed");
      expect(await balance()).toBe(before);

      ok(await Research.prepare(lead, meta, id));
      await drain();
      expect(await statusOf(id)).toBe("awaiting_approval");
      expect(await balance()).toBe(before - FEE);
      expect((await db<{ f: number }>("select prepare_fee f from research.experiments where id = $1", [id]))[0].f).toBe(FEE);
    });
  });

  it("gives back only the fee of the try that didn't work when a finished focus group is built again", async () => {
    await withFee(async () => {
      const before = await balance();
      const id = await created();
      ok(await Research.prepare(lead, meta, id));
      await drain();
      ok(await Research.prepare(lead, meta, id));
      expect(await balance()).toBe(before - 2 * FEE);
      ok(await Research.cancel(lead, meta, id));
      expect(await balance()).toBe(before - FEE);
    });
  });
});

describe("what the experiment page says after a stop or a failure", () => {
  const activity = async (id: string) => ok(await Research.experimentActivity(lead, id));
  const step = (a: Awaited<ReturnType<typeof activity>>, key: string) => a.steps.find((s) => s.key === key)!.state;

  it("stopped while preparing: nothing is shown as approved, and the next step is to build again", async () => {
    const id = await created();
    ok(await Research.prepare(lead, meta, id));
    ok(await Research.cancel(lead, meta, id));
    const a = await activity(id);
    expect(step(a, "approval")).toBe("waiting");
    expect(step(a, "evidence")).not.toBe("done");
    expect(a.next).toMatch(/Build focus group/);
    expect(ok(await Research.progress(lead, id)).ran).toBe(false);
  });

  it("stopped after it was queued: the approved group is kept, and the next step is to run it again", async () => {
    const id = await created();
    ok(await Research.prepare(lead, meta, id));
    await drain();
    ok(await Research.approveFocusGroup(lead, meta, id));
    ok(await Research.run(lead, meta, id, { acceptedEstimateId: ok(await Research.estimateCost(lead, id)).estimateId }));
    ok(await Research.cancel(lead, meta, id));
    const a = await activity(id);
    expect(step(a, "approval")).toBe("done");
    expect(a.next).toMatch(/Run experiment again/);
    expect(a.restart).toBe(true);
    expect(ok(await Research.progress(lead, id)).ran).toBe(true);
  });
});

describe("the experiments list", () => {
  it("finds what is being prepared, waiting for approval and running, and pages through a long list", async () => {
    const preparing = await created();
    ok(await Research.prepare(lead, meta, preparing));
    const list = async (f: Research.LibraryFilter) => ok(await Research.library(lead, f)).map((e) => e.id);
    expect(await list({ status: "preparing" })).toEqual([preparing]);
    await drain();
    expect(await list({ status: "awaiting_approval" })).toContain(preparing);
    ok(await Research.approveFocusGroup(lead, meta, preparing));
    ok(await Research.run(lead, meta, preparing, { acceptedEstimateId: ok(await Research.estimateCost(lead, preparing)).estimateId }));
    expect(await list({ status: "running" })).toEqual([preparing]);
    const first = await list({ limit: 2 }), second = await list({ limit: 2, offset: 2 });
    expect(first).toHaveLength(2);
    expect(second.some((x) => first.includes(x))).toBe(false);
  });
});

describe("background jobs that are cut off", () => {
  it("gives up after the last try instead of repeating the paid work for ever", async () => {
    const id = await created();
    ok(await Research.prepare(lead, meta, id));
    await cutOff(id);
    await drain();
    expect(await statusOf(id)).toBe("failed");
    expect((await db<{ status: string }>("select status from research.jobs where experiment_id = $1", [id]))[0].status).toBe("failed");
  });
});

describe("each try keeps to itself (security review of the Prove pull request, 23 Dec 2026)", () => {
  /** Takes this many jobs of this business, without moving the clock. */
  async function step(n = 1) {
    Research.setJobTenantsForTests([t]);
    try { await Research.runResearchJobs(n); } finally { Research.setJobTenantsForTests(null); }
  }
  const refOf = async (id: string) => (await db<{ r: string | null }>("select engine_ref r from research.experiments where id = $1", [id]))[0].r;
  const runIt = async (id: string) => ok(await Research.run(lead, meta, id, { acceptedEstimateId: ok(await Research.estimateCost(lead, id)).estimateId }));
  /** An experiment whose run is going on the engine. */
  async function running() {
    const id = await created();
    ok(await Research.prepare(lead, meta, id));
    await drain();
    ok(await Research.approveFocusGroup(lead, meta, id));
    await runIt(id);
    await step();
    expect(await refOf(id)).toBeTruthy();
    return id;
  }
  /** Puts an already finished job back as if the worker had been cut off on its last try, just before it said "done". */
  const cutOffAfter = (id: string, op: string) => db("update research.jobs set status = 'running', attempts = max_attempts, started_at = now() - interval '6 minutes' where id = (select min(id) from research.jobs where experiment_id = $1 and operation = $2)", [id, op]);
  /** The demo engine, remembering which of its runs it was told to stop. */
  function watched() {
    const stopped: string[] = [];
    setEngineForTests({ ...engine, async cancel(ref) { stopped.push(ref.experimentId); return engine.cancel(ref); } });
    return stopped;
  }

  it("stopping a run and running it again straight away stops the first run on the engine, not the second", async () => {
    const stopped = watched();
    const id = await running();
    const first = await refOf(id);
    ok(await Research.cancel(lead, meta, id));
    await runIt(id);
    await drain();
    expect(stopped).toEqual([first]);
    expect(await statusOf(id)).toBe("complete");
  });

  it("a preparation that was stopped can't hand its focus group to the next one", async () => {
    const id = await created();
    let reads = 0;
    setEvidenceSourcesForTests([{ key: "market", gather: async () => {
      // While the first preparation is reading, the person stops it and asks again.
      if (++reads === 1) { ok(await Research.cancel(lead, meta, id)); ok(await Research.prepare(lead, meta, id)); }
      return [];
    } }]);
    try {
      ok(await Research.prepare(lead, meta, id));
      await step();
      expect(await statusOf(id)).toBe("preparing");
      await drain();
      expect(reads).toBe(2);
      expect(await statusOf(id)).toBe("awaiting_approval");
    } finally { setEvidenceSourcesForTests(null); }
  });

  it("an old preparation that is given up on doesn't fail the new one or give its fee back", async () => {
    await withFee(async () => {
      const before = await balance();
      const id = await created();
      ok(await Research.prepare(lead, meta, id));
      ok(await Research.cancel(lead, meta, id));
      ok(await Research.prepare(lead, meta, id));
      await cutOffAfter(id, "prepare");
      await drain();
      expect(await statusOf(id)).toBe("awaiting_approval");
      expect(await balance()).toBe(before - FEE);
    });
  });

  it("work that was finished before the cut-off stays finished", async () => {
    const id = await created();
    ok(await Research.prepare(lead, meta, id));
    await drain();
    await cutOffAfter(id, "prepare");
    await drain();
    expect(await statusOf(id)).toBe("awaiting_approval");
  });

  it("a run given up on while it was starting is stopped on the engine too", async () => {
    const stopped = watched();
    const id = await running();
    const ref = await refOf(id);
    // The engine had been told to start, but the worker was cut off before it wrote that down.
    await db("update research.experiments set status = 'queued', started_at = null where id = $1", [id]);
    await db("update research.jobs set status = 'done' where experiment_id = $1", [id]);
    await cutOffAfter(id, "start");
    await drain();
    expect(await statusOf(id)).toBe("failed");
    expect(stopped).toEqual([ref]);
  });

  it("gives back the fee that was charged for that try, whatever the fee is now", async () => {
    await withFee(async () => {
      const before = await balance();
      const id = await created();
      ok(await Research.prepare(lead, meta, id));
      await drain();
      ok(await Research.prepare(lead, meta, id));
      ok(await setResearchSettings(admin, meta, { prepareFeeCredits: FEE * 4 }) as never);
      ok(await Research.cancel(lead, meta, id));
      expect(await balance()).toBe(before - FEE);
      ok(await Research.prepare(lead, meta, id));
      ok(await setResearchSettings(admin, meta, { prepareFeeCredits: 0 }) as never);
      ok(await Research.cancel(lead, meta, id));
      expect(await balance()).toBe(before - FEE);
    });
  });
});

describe("persona chat", () => {
  it("gives the credits back when the personas' answers can't be used", async () => {
    const id = await finished();
    setEngineForTests({ ...engine, async ask() { return [{ personaId: "P99-not-asked", answer: "Hello" }]; } });
    const before = await balance();
    const chatId = ok(await Chat.askPersonas(lead, meta, id, { personaIds: "all", question: "Any thoughts?", acceptedCredits: 6 })).chatId;
    await drain();
    expect(ok(await Chat.listChats(lead, id)).find((x) => x.id === chatId)?.status).toBe("failed");
    expect(await balance()).toBe(before);
  });
});

describe("the same limits however an experiment is started", () => {
  /** Every way of starting a new experiment from a finished one. */
  async function ways(id: string) {
    const goal = ok(await Outcomes.startOutcome(lead, meta, id, { target: { kind: "positive_share", percent: 100 } })).goalId;
    const p = ok(await Outcomes.getOutcome(lead, goal)).pending!;
    const same = ok(await Reruns.rerunPanel(lead, id)).credits.same!;
    return {
      "follow-up": () => Research.followUp(lead, meta, id),
      "rerun": () => Reruns.startRerun(lead, meta, id, { ranks: [1], group: "same", acceptedCredits: same }),
      "rerun with a new focus group": () => Reruns.startRerun(lead, meta, id, { ranks: [1], group: "new", acceptedCredits: 0 }),
      "outcome round": () => Outcomes.approveRound(lead, meta, goal, { round: 1, keep: [p.variants[0].id], acceptedCredits: p.estimateCredits / p.variants.length }),
    };
  }

  it("refuses while that kind of test is paused", async () => {
    const id = await finished();
    const w = await ways(id);
    await db("update research.engines set enabled = false, disabled_reason = 'Testing a pause'");
    const before = await balance();
    for (const [name, go] of Object.entries(w)) expect(err(await go()), name).toMatch(/paused/i);
    expect(await balance()).toBe(before);
  });

  it("refuses once the month's experiments are used up", async () => {
    const id = await finished();
    const w = await ways(id);
    const n = (await db<{ n: number }>("select count(*)::int n from research.experiments where tenant_id = $1", [t]))[0].n;
    await planAllows(n);
    for (const [name, go] of Object.entries(w)) expect(err(await go()), name).toMatch(new RegExp(`includes ${n} experiments a month`));
  });

  it("counts every run a round would start, not just one", async () => {
    const id = await finished();
    const same = ok(await Reruns.rerunPanel(lead, id)).credits.same!;
    const n = (await db<{ n: number }>("select count(*)::int n from research.experiments where tenant_id = $1", [t]))[0].n;
    await planAllows(n + 1);
    expect(err(await Reruns.startRerun(lead, meta, id, { ranks: [1, 2], group: "same", acceptedCredits: 2 * same }))).toMatch(/1 left this month/);
    ok(await Reruns.startRerun(lead, meta, id, { ranks: [1], group: "same", acceptedCredits: same }));
  });
});

describe("desired outcome when runs don't finish", () => {
  it("a round whose runs all failed doesn't count as progress flattening, and its changes can be tried again", async () => {
    const id = await finished();
    const g = ok(await Outcomes.startOutcome(lead, meta, id, { target: { kind: "positive_share", percent: 100 } })).goalId;
    const first = ok(await Outcomes.getOutcome(lead, g)).pending!;
    const changes = first.variants.map((v) => v.change);
    // Two rounds in a row where nothing finishes: more than enough to look "flat" if they were counted.
    for (const round of [1, 2]) {
      const p = ok(await Outcomes.getOutcome(lead, g)).pending!;
      expect(p.round).toBe(round);
      expect(p.variants.map((v) => v.change)).toEqual(changes);
      const r = ok(await Outcomes.approveRound(lead, meta, g, { round, keep: p.variants.map((v) => v.id), acceptedCredits: p.estimateCredits }));
      for (const e of r.experiments) ok(await Research.cancel(lead, meta, e));
    }
    const v = ok(await Outcomes.getOutcome(lead, g));
    expect(v.status).toBe("active");
    expect(v.roundsDone).toBe(0);
    expect(v.pending!.round).toBe(3);
  });
});

describe("the owner's overview", () => {
  it("counts every experiment that ran, not only the first thousand, and no drafts", async () => {
    const before = ok(await Research.ownerOverview(owner));
    await db(`insert into research.experiments(tenant_id, created_by, model_type, brief, audience, inputs, status, created_at, queued_at)
      select $1, $2, 'buyer_panel', 'An old experiment, number ' || n, '{}'::jsonb, '{}'::jsonb, 'failed', now() - interval '400 days', now() - interval '400 days' from generate_series(1, 1005) n`, [t, lead.userId]);
    await created(); // saved, never run
    const after = ok(await Research.ownerOverview(owner));
    expect(after.experimentsAllTime).toBe(before.experimentsAllTime + 1005);
    expect(after.experimentsThisMonth).toBe(before.experimentsThisMonth);
    expect(after.recent).toHaveLength(5);
  });
});
