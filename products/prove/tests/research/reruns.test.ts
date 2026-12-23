import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import * as Research from "@/products/prove/research";
import * as Reruns from "@/products/prove/research/reruns";
import { setEngineForTests } from "@/products/prove/research/engine";
import { mockEngine } from "@/products/prove/research/adapters/mock";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import type { Forecast } from "@/products/prove/research/insights";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";
import { runToComplete } from "../../../../tests/helpers/research";
import * as Disclaimer from "@/products/prove/disclaimer";

/**
 * Reruns with an improvement (2026-12-10, step 5): one run per chosen improvement, with the same, a new or a saved
 * focus group; the estimate shown is kept to compare with what really happened; members ask and the owner or a lead
 * (never the person who asked) starts it; credits, budget and the active-run limit apply as for any run.
 */

const meta = { ip: "203.0.113.15", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: Research.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const err = <T>(r: Research.Result<T>): string => { if (r.ok) throw new Error("expected a refusal"); return r.error; };

const INPUT = {
  modelType: "buyer_panel" as const,
  brief: "We sell an AI receptionist that answers missed calls for dental clinics and books appointments straight into their calendar.",
  audience: { description: "Owners and office managers of independent dental clinics", industries: ["Dental clinics"], locations: ["Texas"], jobTitles: ["Practice owner", "Office manager"] },
  inputs: { options: ["$99 a month", "$899 a year"], personaCount: 6, rounds: 2 },
};

let t: string, owner: Actor, lead: Actor, member: Actor, rep: Actor, other: Actor;
let clock: { t: number };
const balance = async () => (await db<{ b: number }>("select coalesce(sum(delta),0)::int b from billing.credit_ledger where tenant_id = $1", [t]))[0].b;
async function drain() {
  Research.setJobTenantsForTests([t]);
  try { for (let i = 0; i < 12; i++) { const r = await Research.runResearchJobs(30); if (!r.done && !r.failed) return; clock.t += 200_000; } }
  finally { Research.setJobTenantsForTests(null); }
}
async function finished(actor: Actor = lead) {
  const id = ok(await Research.createExperiment(actor, meta, INPUT as never)).experimentId;
  await runToComplete(actor, meta, id, clock);
  expect(ok(await Research.getStatus(actor, id)).status).toBe("complete");
  return id;
}

beforeAll(async () => {
  t = await makeTenant(`Rerun Co ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.accounts(tenant_id) values ($1)", [t]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 1000000, 'Test credits', 'opening')", [t]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  lead = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  member = { userId: await makeUser(t, "marketing_member"), tenantId: t, role: "marketing_member" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  const o = await makeTenant(`Rerun Other ${randomUUID().slice(0, 4)}`);
  other = { userId: await makeUser(o, "marketing_lead"), tenantId: o, role: "marketing_lead" };
  for (const a of [owner, lead, member, other]) ok(await Disclaimer.acceptDisclaimer(a, meta, { version: Disclaimer.DISCLAIMER.version, understood: true }));
});
beforeEach(async () => {
  clock = { t: Date.now() };
  setEngineForTests(mockEngine({ now: () => clock.t }));
  Research.setJobTimingForTests({ pollMs: 0, retryMs: 0 });
  await db("update research.experiments set status = 'cancelled' where tenant_id = $1 and status not in ('draft','complete','failed','cancelled')", [t]);
  await db("update research.jobs set status = 'done' where tenant_id = $1 and status in ('queued','running')", [t]);
});
afterEach(() => { setEngineForTests(null); Research.setJobTimingForTests(null); });

describe("calibration", () => {
  const f = (now: number, expected: number): Forecast => ({ metric: "positive_share", now, expected, low: now, high: expected, moves: [], basis: "estimate" });
  it("needs two reruns that promised a gain, and compares real gains with promised ones", () => {
    expect(Reruns.calibrationFrom([{ forecast: f(20, 40), actual: 30 }])).toBeNull();
    expect(Reruns.calibrationFrom([{ forecast: f(20, 40), actual: 30 }, { forecast: f(20, 20), actual: 50 }])).toBeNull();
    expect(Reruns.calibrationFrom([{ forecast: f(20, 40), actual: 30 }, { forecast: f(10, 30), actual: 20 }])).toEqual({ factor: 0.5, runs: 2 });
  });
  it("is kept between 0.2 and 1.5", () => {
    expect(Reruns.calibrationFrom([{ forecast: f(20, 30), actual: 90 }, { forecast: f(20, 30), actual: 90 }])!.factor).toBe(1.5);
    expect(Reruns.calibrationFrom([{ forecast: f(20, 30), actual: 0 }, { forecast: f(20, 30), actual: 10 }])!.factor).toBe(0.2);
  });
});

describe("rerunning with the same focus group", () => {
  it("starts one run per improvement, holds credits, and keeps the estimate shown", async () => {
    const id = await finished();
    const panel = ok(await Reruns.rerunPanel(lead, id));
    expect(panel.improvements.length).toBeGreaterThan(1);
    expect(panel.can).toEqual({ start: true, ask: true });
    const ranks = panel.improvements.slice(0, 2).map((x) => x.rank);
    const before = await balance();
    const r = ok(await Reruns.startRerun(lead, meta, id, { ranks, group: "same", acceptedCredits: panel.credits.same! * 2 }));
    expect(r.experiments).toHaveLength(2);
    expect(r.requested).toBe(false);
    expect(await balance()).toBe(before - panel.credits.same! * 2);
    const audit = await db<{ action: string }>("select action from platform.audit_log where target_id = $1 and action like 'research.rerun%'", [id]);
    expect(audit.map((a) => a.action)).toEqual(["research.rerun_started"]);
    await drain();
    const after = ok(await Reruns.rerunPanel(lead, id));
    expect(after.reruns.map((x) => x.version)).toEqual(["Version B", "Version C"]);
    expect(after.reruns.every((x) => x.status === "complete" && x.actual !== null && x.groupLabel === "Same focus group")).toBe(true);
    expect(after.reruns[0].forecast).toEqual(panel.improvements[0].forecast);
  });

  it("refuses when the estimate changed since it was shown", async () => {
    const id = await finished();
    const panel = ok(await Reruns.rerunPanel(lead, id));
    expect(err(await Reruns.startRerun(lead, meta, id, { ranks: [panel.improvements[0].rank], group: "same", acceptedCredits: panel.credits.same! + 1 }))).toMatch(/now costs up to/);
  });

  it("refuses more runs than the business may have going at once", async () => {
    const id = await finished();
    const panel = ok(await Reruns.rerunPanel(lead, id));
    const all = panel.improvements.map((x) => x.rank);
    ok(await Reruns.startRerun(lead, meta, id, { ranks: all, group: "same", acceptedCredits: panel.credits.same! * all.length }));
    expect(err(await Reruns.startRerun(lead, meta, id, { ranks: [all[0]], group: "same", acceptedCredits: panel.credits.same! }))).toMatch(/at once/);
  });
});

describe("other focus groups", () => {
  it("nothing new is prepared or rerun while that kind of test is switched off (S-425)", async () => {
    const id = await finished();
    const panel = ok(await Reruns.rerunPanel(lead, id));
    const off: Actor = { ...lead, partsOff: ["prove"] };
    const count = async () => (await db<{ n: number }>("select count(*)::int n from research.experiments where tenant_id = $1", [t]))[0].n;
    const before = await count();
    for (const group of ["new", "same"] as const) {
      const r = await Reruns.startRerun(off, meta, id, { ranks: [panel.improvements[0].rank], group, acceptedCredits: group === "new" ? 0 : panel.credits.same! }).catch((e: unknown) => ({ ok: false, error: String(e) }));
      expect(r.ok).toBe(false);
    }
    expect(await count()).toBe(before);
  });

  it("a new focus group is built from the changed brief and waits for approval; nothing is charged yet", async () => {
    const id = await finished();
    const panel = ok(await Reruns.rerunPanel(lead, id));
    const before = await balance();
    const r = ok(await Reruns.startRerun(lead, meta, id, { ranks: [panel.improvements[0].rank], group: "new", acceptedCredits: 0 }));
    expect(r.prepare).toEqual(r.experiments);
    expect(await balance()).toBe(before);
    await Research.prepareNow(t, r.experiments[0]);
    expect(ok(await Research.getStatus(lead, r.experiments[0])).status).toBe("awaiting_approval");
    const view = ok(await Reruns.rerunPanel(lead, id)).reruns.find((x) => x.experimentId === r.experiments[0])!;
    expect(view.status).toBe("awaiting_approval");
  });

  it("another saved focus group of the same research model can be used", async () => {
    const first = await finished();
    const id = await finished();
    const panel = ok(await Reruns.rerunPanel(lead, id));
    expect(panel.savedGroups.map((g) => g.experimentId)).toContain(first);
    const r = ok(await Reruns.startRerun(lead, meta, id, { ranks: [panel.improvements[0].rank], group: "saved", savedFrom: first, acceptedCredits: panel.credits.saved[first] }));
    const snap = await db<{ a: string; b: string }>(`select (select snapshot->'personas'->0->>'personaId' from research.focus_groups where experiment_id = $1) a,
      (select snapshot->'personas'->0->>'personaId' from research.focus_groups where experiment_id = $2) b`, [first, r.experiments[0]]);
    expect(snap[0].b).toBe(snap[0].a);
  });

  it("refuses a saved group that isn't this business's", async () => {
    const id = await finished();
    const panel = ok(await Reruns.rerunPanel(lead, id));
    expect(err(await Reruns.startRerun(lead, meta, id, { ranks: [panel.improvements[0].rank], group: "saved", savedFrom: randomUUID(), acceptedCredits: 1 }))).toMatch(/can’t be used/);
  });
});

describe("who can rerun", () => {
  it("a member asks; the owner or a lead starts it; nobody decides their own ask", async () => {
    const id = await finished();
    const panel = ok(await Reruns.rerunPanel(member, id));
    expect(panel.can).toEqual({ start: false, ask: true });
    const r = ok(await Reruns.startRerun(member, meta, id, { ranks: [panel.improvements[0].rank], group: "same", acceptedCredits: panel.credits.same! }));
    expect(r.requested).toBe(true);
    expect(r.experiments).toEqual([]);
    const [rerunId] = r.reruns;
    await expect(Reruns.decideRerun(member, meta, rerunId, { start: true, acceptedCredits: panel.credits.same! })).rejects.toBeInstanceOf(ForbiddenError);
    const started = ok(await Reruns.decideRerun(owner, meta, rerunId, { start: true, acceptedCredits: panel.credits.same! }));
    expect(started.experimentId).toBeTruthy();
    expect(err(await Reruns.decideRerun(lead, meta, rerunId, { start: false, acceptedCredits: 0 }))).toMatch(/already been decided/);
  });

  it("a lead can't decide a rerun the lead asked for", async () => {
    const id = await finished();
    const panel = ok(await Reruns.rerunPanel(lead, id));
    // A lead's own reruns start straight away, so make one a request directly to check the rule.
    const rows = await withPlatform(PLATFORM_ACTOR, async (q) => (await q.query<{ id: string }>(`insert into research.reruns(tenant_id, base_id, rank, change, group_choice, forecast, requested_by)
      values ($1, $2, $3, 'x', 'same', '{}'::jsonb, $4) returning id`, [t, id, panel.improvements[0].rank, lead.userId])).rows);
    expect(err(await Reruns.decideRerun(lead, meta, rows[0].id, { start: true, acceptedCredits: panel.credits.same! }))).toMatch(/Someone else/);
  });

  it("sales never sees or starts reruns, and another business can't touch them", async () => {
    const id = await finished();
    await expect(Reruns.rerunPanel(rep, id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(Reruns.startRerun(rep, meta, id, { ranks: [1], group: "same", acceptedCredits: 0 })).rejects.toBeInstanceOf(ForbiddenError);
    expect(err(await Reruns.rerunPanel(other, id))).toMatch(/doesn’t exist/);
    expect(err(await Reruns.startRerun(other, meta, id, { ranks: [1], group: "same", acceptedCredits: 0 }))).toMatch(/doesn’t exist/);
  });
});
