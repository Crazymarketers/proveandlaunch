import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as Research from "@/products/prove/research";
import { routeFor, setEngineForTests } from "@/products/prove/research/engine";
import { mockEngine } from "@/products/prove/research/adapters/mock";
import { mirofishEngine } from "@/products/prove/research/adapters/mirofish";
import { agentsocietyEngine } from "@/products/prove/research/adapters/agentsociety";
import { setFiguresFetchForTests } from "@/products/prove/research/figures";
import { setEvidenceSourcesForTests } from "@/products/prove/research/evidence";
import { PUBLIC_FIGURES_SOURCE } from "@/products/prove/research/reaction-market";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, acceptDisclaimer, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";
import { fakeEngineOptions } from "../../../../tests/helpers/fake-engine";

const meta = { ip: "203.0.113.9", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: Research.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const ENGINE_NAMES = /tinytroupe|concordia|mirofish|agentsociety|\bmock\b|zep/i;
const SEED = "CONFIDENTIAL-SEED: margins fell 4 points last year and the board wants them back.";

const REACTION = {
  modelType: "reaction" as const,
  brief: "From 1 March our monthly bookkeeping plan goes from $149 to $179 for all existing and new clients.",
  audience: { description: "Owners of small service businesses who use Acme Bookkeeping", jobTitles: ["Owner"] },
  inputs: {
    announcementType: "price_rise", rounds: 4, personaCount: 40,
    stakeholders: [
      { kind: "customers", label: "Existing clients", weight: "high" }, { kind: "employees", label: "Bookkeepers" },
      { kind: "competitors", label: "Local bookkeeping firms", weight: "low" }, { kind: "media", label: "Local business press", weight: "low" },
    ],
    competitors: [{ name: "Ledger Lane" }],
    seedDocuments: [{ title: "Board note", text: SEED }],
  },
};
const MARKET = {
  modelType: "market" as const,
  brief: "Acme Books is bookkeeping software with a human bookkeeper on call for small service businesses.",
  audience: { description: "Owners of service businesses with 2 to 20 staff", jobTitles: ["Owner", "Office manager"], industries: ["Professional services"] },
  inputs: {
    product: { name: "Acme Books", category: "Bookkeeping software", sells: "b2b", price: { amount: 49, currency: "USD", period: "monthly" } },
    markets: [{ name: "Kenya", kind: "country", countryCode: "KE" }, { name: "Lagos", kind: "city", countryCode: "NG" }, { name: "Ghana", kind: "country", countryCode: "GH" }],
    personaCount: 20, horizonMonths: 12,
  },
};

/** A fake World Bank answering every indicator for every country asked. */
function worldBank() {
  const urls: string[] = [];
  const f = async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    const m = url.match(/\/country\/([^/]+)\/indicator\/([^?]+)/)!;
    const rows = decodeURIComponent(m[1]).split(";").map((cc) => ({ indicator: { id: m[2] }, country: { id: cc, value: `Country ${cc}` }, date: "2023", value: 42 }));
    return new Response(JSON.stringify([{ page: 1 }, rows]), { status: 200 });
  };
  return { f, urls };
}

let acme: string, beta: string, owner: Actor, lead: Actor, rep: Actor, betaOwner: Actor;
const mine: string[] = [];
let clock: { t: number };
const ENV = ["RESEARCH_MIROFISH_URL", "RESEARCH_AGENTSOCIETY_URL", "ENGINE_SERVICE_TOKEN", "RESEARCH_REACTION_LIVE"] as const;
const saved: Record<string, string | undefined> = {};

async function business(label: string) {
  const id = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  mine.push(id);
  await db("insert into billing.accounts(tenant_id) values ($1)", [id]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 1000000, 'Test credits', 'opening')", [id]);
  // Reaction needs at least 20 people and 3 rounds: the enterprise plan allows 200 and 5.
  await db("update identity.tenants set plan_key = 'enterprise' where id = $1", [id]);
  return id;
}
async function finishAll() {
  for (let i = 0; i < 30; i++) {
    const r = await Research.runResearchJobs(20);
    if (!r.done && !r.failed) return;
    clock.t += 600_000;
  }
}
/** Created, prepared (evidence and personas) and the focus group approved: ready to run. */
async function approved(actor: Actor, input: Record<string, unknown>) {
  const id = ok(await Research.createExperiment(actor, meta, input as never)).experimentId;
  ok(await Research.prepare(actor, meta, id));
  await finishAll();
  ok(await Research.approveFocusGroup(owner, meta, id));
  return id;
}
async function startRun(actor: Actor, id: string) {
  const est = ok(await Research.estimateCost(actor, id));
  ok(await Research.run(actor, meta, id, { acceptedEstimateId: est.estimateId }));
}
async function runToEnd(actor: Actor, input: Record<string, unknown>) {
  const id = await approved(actor, input);
  await startRun(actor, id);
  await finishAll();
  return id;
}

beforeAll(async () => {
  for (const k of ENV) saved[k] = process.env[k];
  acme = await business("Acme Bookkeeping");
  owner = { userId: await makeUser(acme, "owner"), tenantId: acme, role: "owner" };
  lead = { userId: await makeUser(acme, "marketing_lead"), tenantId: acme, role: "marketing_lead" };
  rep = { userId: await makeUser(acme, "sales"), tenantId: acme, role: "sales" };
  beta = await business("Beta Co");
  betaOwner = { userId: await makeUser(beta, "owner"), tenantId: beta, role: "owner" };
  await acceptDisclaimer(owner, lead, betaOwner);
  Research.setJobTimingForTests({ pollMs: 0, retryMs: 0 });
  Research.setJobTenantsForTests(mine);
});
beforeEach(() => {
  clock = { t: Date.now() };
  setEngineForTests(mockEngine({ now: () => clock.t }));
  setFiguresFetchForTests(worldBank().f);
  // No web searches in tests: the World Bank figures (faked above) are the only evidence source.
  setEvidenceSourcesForTests([PUBLIC_FIGURES_SOURCE]);
});
afterEach(() => {
  setEngineForTests(null);
  setEvidenceSourcesForTests(null);
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});
afterAll(() => { Research.setJobTimingForTests(null); Research.setJobTenantsForTests(null); setFiguresFetchForTests(null); });

describe("routing", () => {
  beforeEach(() => { setEngineForTests(null); for (const k of ENV) delete process.env[k]; });

  it("uses the demo engine while an engine service isn't configured", () => {
    expect(routeFor("reaction")).toBe("mock");
    expect(routeFor("market")).toBe("mock");
  });

  it("sends Market to its engine service once it is configured", () => {
    process.env.RESEARCH_AGENTSOCIETY_URL = "http://127.0.0.1:8104";
    process.env.ENGINE_SERVICE_TOKEN = "x".repeat(40);
    expect(routeFor("market")).toBe("agentsociety");
  });

  it("keeps Reaction on the demo engine until real Reaction runs are switched on", () => {
    process.env.RESEARCH_MIROFISH_URL = "http://127.0.0.1:8103";
    process.env.ENGINE_SERVICE_TOKEN = "x".repeat(40);
    expect(routeFor("reaction")).toBe("mock");
    process.env.RESEARCH_REACTION_LIVE = "yes";
    expect(routeFor("reaction")).toBe("mock");
    process.env.RESEARCH_REACTION_LIVE = "true";
    expect(routeFor("reaction")).toBe("mirofish");
  });

  it("ignores a short service token", () => {
    process.env.RESEARCH_AGENTSOCIETY_URL = "http://127.0.0.1:8104";
    process.env.ENGINE_SERVICE_TOKEN = "short";
    expect(routeFor("market")).toBe("mock");
  });
});

describe("Scenario C: a price-rise announcement", () => {
  it("produces stakeholder reactions and a timeline for the marketing lead", async () => {
    const id = await runToEnd(lead, REACTION);
    const r = ok(await Research.getResults(lead, id));
    expect(r.reaction!.announcementType).toBe("price_rise");
    expect(r.reaction!.groups.map((g) => g.label)).toEqual(REACTION.inputs.stakeholders.map((g) => g.label));
    expect(r.reaction!.timeline).toHaveLength(5);
    expect(r.reaction!.timeline[0].label).toBe("First reactions");
    expect(["low", "medium", "high", "critical"]).toContain(r.reaction!.riskLevel);
    expect(r.reaction!.messaging.length).toBeGreaterThan(0);
    expect(r.reaction!.competitorResponses.map((c) => c.competitor)).toEqual(["Ledger Lane"]);
    expect(r.buyerProfile).toBeNull();
    expect(JSON.stringify(r)).not.toMatch(ENGINE_NAMES);
  });

  it("keeps the seed documents and brief out of the audit log and events", async () => {
    const id = ok(await Research.createExperiment(owner, meta, REACTION as never)).experimentId;
    const audit = await db<{ metadata: unknown }>("select metadata from platform.audit_log where target_id = $1", [id]);
    const events = await db<{ payload: unknown }>("select payload from platform.events_outbox where payload->>'experimentId' = $1", [id]);
    expect(audit.length).toBeGreaterThan(0);
    const text = JSON.stringify([audit, events]);
    expect(text).not.toContain("CONFIDENTIAL-SEED");
    expect(text).not.toContain("$179");
    expect(audit[0].metadata).toMatchObject({ modelType: "reaction", stakeholders: 4, seedDocuments: 1, seedCharacters: SEED.length, rounds: 4, personaCount: 40 });
  });

  it("has no buyer profile to send to sales", async () => {
    const id = await runToEnd(owner, REACTION);
    expect(await withTenant({ tenantId: acme, userId: owner.userId, role: "owner" }, (q) => Research.buyerProfileFor(q, id))).toBeNull();
  });
});

describe("Scenario D: three markets compared", () => {
  it("ranks the markets with reasons on the demo engine", async () => {
    const id = await runToEnd(lead, MARKET);
    const r = ok(await Research.getResults(lead, id));
    expect(r.market!.markets.map((m) => m.rank)).toEqual([1, 2, 3]);
    expect(r.market!.markets.map((m) => m.name).sort()).toEqual(["Ghana", "Kenya", "Lagos"]);
    for (const m of r.market!.markets) {
      expect(m.reasons.length).toBeGreaterThan(0);
      expect(m.entryStrategy.firstSteps.length).toBeGreaterThan(0);
    }
    expect(JSON.stringify(r)).not.toMatch(ENGINE_NAMES);
  });

  it("on the engine service, sends World Bank figures and shows them as sources", async () => {
    const opts = fakeEngineOptions();
    setEngineForTests(agentsocietyEngine(opts));
    const id = await runToEnd(owner, MARKET);
    const sent = opts.fake.requests[0].body as { inputs: { market: Research.MarketContext; evidence: { ref: string; title: string }[] } };
    expect(sent.inputs.market.markets.map((m) => m.countryCode)).toEqual(["KE", "NG", "GH"]);
    expect(sent.inputs.market.markets[0].figures.length).toBeGreaterThan(0);
    // Each market points at its country's World Bank item, numbered like any other evidence.
    const kenya = sent.inputs.market.markets[0];
    expect(sent.inputs.evidence.find((e) => e.ref === kenya.evidenceId)!.title).toBe("World Bank, World Development Indicators: Country KE");
    const r = ok(await Research.getResults(owner, id));
    expect(r.evidence.filter((e) => e.kind === "dataset").map((e) => e.title)).toContain("World Bank, World Development Indicators: Country KE");
    expect(r.market!.markets.find((m) => m.name === "Kenya")!.reasons.find((x) => x.basis === "figure")!.evidenceId).toBe(kenya.evidenceId);
    expect(r.market!.markets.find((m) => m.name === "Lagos")!.figures.every((f) => f.countryLevel)).toBe(true);
    expect(r.market!.markets.flatMap((m) => m.reasons).some((x) => x.basis === "figure")).toBe(true);
  });

  it("still runs when the World Bank is unreachable, with no figure-based reasons", async () => {
    setFiguresFetchForTests(async () => { throw new Error("blocked"); });
    const opts = fakeEngineOptions();
    setEngineForTests(agentsocietyEngine(opts));
    const id = await runToEnd(owner, { ...MARKET, inputs: { ...MARKET.inputs, markets: [{ name: "Rwanda", kind: "country", countryCode: "RW" }, { name: "Uganda", kind: "country", countryCode: "UG" }] } });
    const r = ok(await Research.getResults(owner, id));
    expect(r.market!.markets.flatMap((m) => m.reasons).every((x) => x.basis !== "figure")).toBe(true);
    expect(r.evidence.some((e) => e.kind === "dataset")).toBe(false);
  });
});

describe("results are checked against what the business asked", () => {
  async function tampered(input: Record<string, unknown>, tamper: (r: any) => void, which: "market" | "reaction" = "market") { // eslint-disable-line @typescript-eslint/no-explicit-any
    const opts = fakeEngineOptions({ tamper });
    setEngineForTests(which === "market" ? agentsocietyEngine(opts) : mirofishEngine(opts));
    const id = await runToEnd(owner, input);
    return ok(await Research.getStatus(owner, id));
  }
  const INCOMPLETE = "The research run came back incomplete. Try running it again.";

  it("fails a Market result whose markets aren't the ones asked about", async () => {
    const s = await tampered(MARKET, (r) => { r.market.markets.find((m: { name: string }) => m.name === "Kenya").countryCode = "NG"; });
    expect([s.status, s.error]).toEqual(["failed", INCOMPLETE]);
  });

  it("fails a Market result with a different horizon", async () => {
    const s = await tampered(MARKET, (r) => { r.market.horizonMonths = 36; });
    expect([s.status, s.error]).toEqual(["failed", INCOMPLETE]);
  });

  it("fails a Market result that invents buyers for a consumer product", async () => {
    const b2c = { ...MARKET, inputs: { ...MARKET.inputs, product: { ...MARKET.inputs.product, sells: "b2c" } } };
    const s = await tampered(b2c, (r) => { r.buyerProfile = { industries: [], companySize: { minEmployees: 1, maxEmployees: null, label: "Any" }, locations: [], jobTitles: ["Parent"], signals: [] }; });
    expect([s.status, s.error]).toEqual(["failed", INCOMPLETE]);
  });

  it("uses the price the business entered, not the engine's", async () => {
    const opts = fakeEngineOptions({ tamper: (r: any) => { // eslint-disable-line @typescript-eslint/no-explicit-any
      r.market.price = { amount: 1, currency: "USD", period: "monthly", yearlyUsd: 12 }; } });
    setEngineForTests(agentsocietyEngine(opts));
    const id = await runToEnd(owner, MARKET);
    expect(ok(await Research.getResults(owner, id)).market!.price).toEqual({ amount: 49, currency: "USD", period: "monthly", yearlyUsd: 588 });
    expect((opts.fake.requests[0].body as { inputs: { market: { yearlyUsd: number } } }).inputs.market.yearlyUsd).toBe(588);
  });

  it("fails a Reaction result whose groups aren't the stakeholders asked about", async () => {
    process.env.RESEARCH_REACTION_LIVE = "true";
    const s = await tampered(REACTION, (r) => { r.reaction.groups[0].label = "Shareholders"; }, "reaction");
    expect([s.status, s.error]).toEqual(["failed", INCOMPLETE]);
  });

  it("fails a Reaction result about a different kind of announcement", async () => {
    const s = await tampered(REACTION, (r) => { r.reaction.announcementType = "launch"; }, "reaction");
    expect([s.status, s.error]).toEqual(["failed", INCOMPLETE]);
  });
});

describe("an engine that isn't set up", () => {
  it("fails at once when the start is refused as not set up", async () => {
    const opts = fakeEngineOptions();
    const engine = mirofishEngine(opts);
    setEngineForTests({ ...engine, run: async () => { throw new (await import("@/products/prove/research/contract")).EngineNotConfigured(); } });
    const id = await approved(owner, REACTION);
    await startRun(owner, id);
    await Research.runResearchJobs(1);
    expect(ok(await Research.getStatus(owner, id)).status).toBe("failed");
  });

  it("fails the run straight away with a plain message, without retrying or falling back to demo data", async () => {
    const id = await approved(owner, REACTION);
    setEngineForTests(mirofishEngine(fakeEngineOptions({ notConfigured: true })));
    await startRun(owner, id);
    await Research.runResearchJobs(1);
    const s = ok(await Research.getStatus(owner, id));
    expect(s.status).toBe("failed");
    expect(s.error).toBe("The research run couldn’t finish. Try running it again.");
    const jobs = await db<{ attempts: number; status: string }>("select attempts, status from research.jobs where experiment_id = $1 and operation = 'start'", [id]);
    expect(jobs).toEqual([{ attempts: 1, status: "done" }]);
  });
});

describe("isolation", () => {
  it("Beta Co can't see, run or read Acme's Reaction or Market experiments", async () => {
    for (const input of [REACTION, MARKET]) {
      const id = await runToEnd(owner, input);
      expect((await Research.getResults(betaOwner, id)).ok).toBe(false);
      expect((await Research.getStatus(betaOwner, id)).ok).toBe(false);
      expect((await Research.run(betaOwner, meta, id)).ok).toBe(false);
      expect(ok(await Research.listExperiments(betaOwner)).map((e) => e.id)).not.toContain(id);
    }
  });

  it("a salesperson gets no research, Reaction and Market included", async () => {
    await expect(Research.createExperiment(rep, meta, REACTION as never)).rejects.toBeInstanceOf(ForbiddenError);
    const id = await runToEnd(owner, MARKET);
    await expect(Research.getResults(rep, id)).rejects.toBeInstanceOf(ForbiddenError);
  });
});
