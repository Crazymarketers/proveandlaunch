import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import * as Research from "@/products/prove/research";
import { setEngineForTests } from "@/products/prove/research/engine";
import { mockEngine } from "@/products/prove/research/adapters/mock";
import { setEvidenceSourcesForTests, type EvidenceSource } from "@/products/prove/research/evidence";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, acceptDisclaimer, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/**
 * Live activity while a focus group is built (2026-12-10): preparing starts straight after the press instead of waiting
 * for the scheduled worker, each step is written to a live log the screen shows as it happens, a job a cut-off worker
 * left "running" is picked up again, and the log is the business's own (RLS) and never names a provider.
 */
const meta = { ip: "203.0.113.9", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: Research.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };

const INPUT = {
  modelType: "buyer_panel" as const,
  brief: "We sell an AI receptionist that answers missed calls for dental clinics and books appointments straight into their calendar.",
  audience: { description: "Owners and office managers of independent dental clinics", industries: ["Dental clinics"], locations: ["Texas"], jobTitles: ["Practice owner", "Office manager"] },
  inputs: { options: ["$99 a month", "$899 a year"], personaCount: 6, rounds: 2 },
  competitors: [],
};

/** A market source, a source the business never sees the name of, and one that fails. */
const SOURCES: EvidenceSource[] = [
  { key: "market", gather: async () => [
    { source: "market", kind: "web", title: "Dental practice market report 2026", url: "https://market.example/dental", snippet: "Clinics lose 1 in 4 calls", publishedAt: "2026-10-01" },
    { source: "market", kind: "web", title: "Front desk staffing", url: "https://market.example/staff", snippet: "", publishedAt: null },
  ] },
  { key: "treg_secret", gather: async () => [{ source: "treg_secret", kind: "web", title: "Vendor item", url: "https://vendor.example/x", snippet: "", publishedAt: null }] },
  { key: "broken", gather: async () => { throw new Error("apollo upstream down"); } },
];

let t: string, o: string, owner: Actor, otherOwner: Actor;
const mine: string[] = [];
async function business(label: string) {
  const id = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  mine.push(id);
  await db("insert into billing.accounts(tenant_id) values ($1)", [id]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 100000, 'Test credits', 'opening')", [id]);
  return id;
}
const created = async (actor: Actor = owner) => ok(await Research.createExperiment(actor, meta, INPUT as never)).experimentId;
const statusOf = async (actor: Actor, id: string) => ok(await Research.getStatus(actor, id)).status;

beforeAll(async () => {
  t = await business("Live Prep Co");
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  o = await business("Other Prep Co");
  otherOwner = { userId: await makeUser(o, "owner"), tenantId: o, role: "owner" };
  await acceptDisclaimer(owner, otherOwner);
});
beforeEach(async () => {
  setEngineForTests(mockEngine({ now: () => Date.now() }));
  setEvidenceSourcesForTests(SOURCES);
  Research.setJobTimingForTests({ pollMs: 0, retryMs: 0 });
  Research.setJobTenantsForTests(mine);
  await db("update research.jobs set status = 'done' where status in ('queued','running') and tenant_id = any($1::uuid[])", [mine]);
  // Each test writes its people afresh rather than bringing back the library's.
  await db("update research.personas set status = 'archived' where tenant_id = any($1::uuid[])", [mine]);
});
afterEach(() => { setEngineForTests(null); setEvidenceSourcesForTests(null); Research.setJobTimingForTests(null); Research.setJobTenantsForTests(null); });

describe("starting straight away", () => {
  it("prepareNow builds the focus group without waiting for the scheduled worker", async () => {
    const id = await created();
    ok(await Research.prepare(owner, meta, id));
    expect(await statusOf(owner, id)).toBe("preparing");
    await Research.prepareNow(t, id);
    expect(await statusOf(owner, id)).toBe("awaiting_approval");
    const jobs = await db<{ status: string }>("select status from research.jobs where experiment_id = $1 and operation = 'prepare'", [id]);
    expect(jobs.map((j) => j.status)).toEqual(["done"]);
  });

  it("does nothing for another business's experiment, or one whose job is already taken", async () => {
    const id = await created();
    ok(await Research.prepare(owner, meta, id));
    await Research.prepareNow(o, id); // wrong business
    expect(await statusOf(owner, id)).toBe("preparing");
    await db("update research.jobs set status = 'running', started_at = now() where experiment_id = $1", [id]);
    await Research.prepareNow(t, id); // the scheduled worker has it
    expect(await statusOf(owner, id)).toBe("preparing");
  });

  it("never throws: a broken preparation is left to the job's normal retries", async () => {
    const id = await created();
    ok(await Research.prepare(owner, meta, id));
    setEvidenceSourcesForTests([{ key: "market", gather: async () => [] }]);
    const writer = (await import("@/products/prove/research/personas"));
    writer.setPersonaWriterForTests({ engine: "demo", write: async () => { throw new Error("writer down"); } });
    try {
      await expect(Research.prepareNow(t, id)).resolves.toBeUndefined();
      const [j] = await db<{ status: string; attempts: number }>("select status, attempts from research.jobs where experiment_id = $1 and operation = 'prepare'", [id]);
      expect(j).toMatchObject({ status: "queued", attempts: 1 });
    } finally { writer.setPersonaWriterForTests(null); }
  });

  it("picks up a job a cut-off worker left running for more than five minutes", async () => {
    const id = await created();
    ok(await Research.prepare(owner, meta, id));
    await db("update research.jobs set status = 'running', attempts = 1, started_at = now() - interval '6 minutes' where experiment_id = $1", [id]);
    await Research.runResearchJobs(5);
    expect(await statusOf(owner, id)).toBe("awaiting_approval");
  });

  it("leaves a job that started a moment ago alone", async () => {
    const id = await created();
    ok(await Research.prepare(owner, meta, id));
    await db("update research.jobs set status = 'running', attempts = 1, started_at = now() - interval '1 minute' where experiment_id = $1", [id]);
    await Research.runResearchJobs(5);
    expect(await statusOf(owner, id)).toBe("preparing");
  });
});

describe("the live log", () => {
  it("records each step in order, in the business's own words", async () => {
    const id = await created();
    ok(await Research.prepare(owner, meta, id));
    await Research.prepareNow(t, id);
    const a = ok(await Research.experimentActivity(owner, id));
    const lines = a.log.map((l) => l.text);
    expect(lines[0]).toBe("Starting to build your focus group");
    expect(lines).toContain("Looked through market news and data: 2 found");
    expect(lines).toContain("Looked through other sources: 1 found");
    expect(lines).toContain("One source didn’t answer, so we went ahead without it");
    expect(lines).toContain("Working out who should be in the room");
    const writing = a.log.filter((l) => /^Writing (person \d of 6|\d people for )/.test(l.text));
    expect(writing.length).toBeGreaterThan(1);
    expect(lines.at(-1)).toMatch(/^Focus group ready: 6 simulated people in \d groups$/);
    // Steps carry counts the screen turns into a progress bar.
    expect(writing[0]).toMatchObject({ step: "personas", done: 0, total: 6 });
    expect(writing.at(-1)!.done).toBeGreaterThan(0);
    expect(a.log.every((l) => typeof l.at === "string")).toBe(true);
  });

  it("says when people come back from the library instead of being written", async () => {
    const first = await created();
    ok(await Research.prepare(owner, meta, first));
    await Research.prepareNow(t, first);
    const id = await created();
    ok(await Research.prepare(owner, meta, id));
    await Research.prepareNow(t, id);
    const lines = ok(await Research.experimentActivity(owner, id)).log.map((l) => l.text);
    expect(lines.filter((l) => /^Bringing back person \d of 6 from your library: /.test(l))).toHaveLength(6);
  });

  it("never names a provider, a source key or a raw error", async () => {
    const id = await created();
    ok(await Research.prepare(owner, meta, id));
    await Research.prepareNow(t, id);
    const text = JSON.stringify(ok(await Research.experimentActivity(owner, id)).log);
    expect(text).not.toMatch(/treg|apollo|upstream|broken|mock/i);
  });

  it("starts afresh when the focus group is built again", async () => {
    const id = await created();
    ok(await Research.prepare(owner, meta, id));
    await Research.prepareNow(t, id);
    ok(await Research.prepare(owner, meta, id)); // rebuild from awaiting approval
    const a = ok(await Research.experimentActivity(owner, id));
    expect(a.log).toEqual([]);
  });

  it("shows the people as they are written while preparing", async () => {
    const id = await created();
    ok(await Research.prepare(owner, meta, id));
    let seen: string[] = [];
    const P = await import("@/products/prove/research/personas");
    P.setPersonaWriterForTests({ engine: "demo", write: async (i) => {
      if (i.index === 1) seen = ok(await Research.experimentActivity(owner, id)).log.map((l) => l.text);
      return P.demoWriter.write(i);
    } });
    try { await Research.prepareNow(t, id); } finally { P.setPersonaWriterForTests(null); }
    // Mid-way, the screen already shows what has been done so far (written outside the preparing transaction).
    expect(seen).toContain("Looked through market news and data: 2 found");
    expect(seen.some((l) => /^Writing /.test(l))).toBe(true);
  });

  it("is kept to each business (row-level security)", async () => {
    const id = await created();
    ok(await Research.prepare(owner, meta, id));
    await Research.prepareNow(t, id);
    const fromOther = await withTenant({ userId: otherOwner.userId, tenantId: o, role: "owner" }, async (q) => (await q.query("select count(*)::int n from research.prepare_log where experiment_id = $1", [id])).rows[0].n);
    expect(fromOther).toBe(0);
    const fromOwn = await withTenant({ userId: owner.userId, tenantId: t, role: "owner" }, async (q) => (await q.query("select count(*)::int n from research.prepare_log where experiment_id = $1", [id])).rows[0].n);
    expect(fromOwn).toBeGreaterThan(5);
    expect((await Research.experimentActivity(otherOwner, id)).ok).toBe(false);
  });
});

describe("honest waiting", () => {
  it("says it has gone quiet when nothing new has happened for two minutes while building", async () => {
    const id = await created();
    ok(await Research.prepare(owner, meta, id));
    expect(ok(await Research.experimentActivity(owner, id)).quiet).toBe(false); // nothing logged yet: still starting
    await db("insert into research.prepare_log(tenant_id, experiment_id, step, text, at) values ($1, $2, 'start', 'Starting to build your focus group', now() - interval '3 minutes')", [t, id]);
    expect(ok(await Research.experimentActivity(owner, id)).quiet).toBe(true);
    await db("insert into research.prepare_log(tenant_id, experiment_id, step, text) values ($1, $2, 'evidence', 'Looked through research papers: 1 found')", [t, id]);
    expect(ok(await Research.experimentActivity(owner, id)).quiet).toBe(false);
  });
});
