import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { ENGINE_FACTORIES } from "@/products/prove/research/engine";
import { EngineNotFound, type EngineOptions, type ResearchEngine } from "@/products/prove/research/contract";
import { fakeEngineOptions } from "../../../../tests/helpers/fake-engine";
import { fakeEngineService } from "./fakes/engine-service";
import { IdeaTestInputsSchema, priceLabel } from "@/products/prove/research/models/idea-test/inputs";
import {
  MODEL_TYPES, STATUSES, PROTOCOL, AudienceSchema, InputsSchema, MarketInputsSchema, ReactionInputsSchema, businessView, panelView, validateResult, ResearchResultSchema,
  type ExperimentInputs, type Inputs, type MarketInputs, type ModelType, type ReactionInputs, type RunPlan,
} from "@/products/prove/research/types";
import { checkTranscript } from "@/products/prove/research/protocol";
import { protocolFor } from "@/products/prove/research/profiles";
import { AD_TEST_INPUTS } from "../../../../tests/helpers/research-fixtures";
import { FAKE_TOKEN, startFakeEngine, type FakeEngine } from "../../../../tests/helpers/fake-engine-service";
import { setAdImageReaderForTests } from "@/products/prove/research/adapters/tinytroupe";

// HTTP adapters run against a local stand-in for their engine service (no LLM, no network beyond localhost).
let fake: FakeEngine;
beforeAll(async () => {
  fake = await startFakeEngine();
  process.env.RESEARCH_TINYTROUPE_URL = fake.url;
  process.env.ENGINE_SERVICE_TOKEN = FAKE_TOKEN;
  setAdImageReaderForTests(async () => ({ bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]), mime: "image/png" }));
});
afterAll(async () => {
  setAdImageReaderForTests(null);
  delete process.env.RESEARCH_TINYTROUPE_URL;
  delete process.env.ENGINE_SERVICE_TOKEN;
  await fake.close();
});
import { segmentsFor, spread } from "@/products/prove/research/personas";

/**
 * Every engine adapter must turn a brief into a valid standard ResearchResult, for every research model it supports,
 * through the same steps the background job uses. New adapters are picked up from ENGINE_FACTORIES automatically.
 */
const audience = AudienceSchema.parse({
  description: "Owners and office managers of independent dental clinics in Texas",
  industries: ["Dental clinics"], companySizes: ["11–50"], locations: ["Texas"], jobTitles: ["Practice owner", "Office manager"],
});
const inputs = InputsSchema.parse({ options: ["$99 a month, cancel any time", "$899 a year, two months free"], personaCount: 12, rounds: 2 });
const ideaInputs = (market: "b2b" | "b2c") => IdeaTestInputsSchema.parse({
  problem: "Dental clinics lose bookings when nobody answers the phone during busy hours.", market,
  pricing: { proposedPrice: 99, model: "subscription_monthly" },
  alternatives: [{ name: "Answering service", kind: "competitor", price: "$250 a month" }],
  features: ["Books straight into the calendar", "Text replies"], personaCount: 12,
});

const BRIEF = "We sell an AI receptionist that answers missed calls for dental clinics and books appointments straight into their calendar.";
const ENGINE_NAMES = /tinytroupe|concordia|mirofish|agentsociety|\bmock\b/i;
const reactionInputs = ReactionInputsSchema.parse({
  announcementType: "price_rise", rounds: 3, personaCount: 30,
  stakeholders: [{ kind: "customers", label: "Existing clients", weight: "high" }, { kind: "employees", label: "Front-desk staff" }, { kind: "media", label: "Local press", weight: "low" }],
  competitors: [{ name: "Smile Desk" }],
  seedDocuments: [{ title: "Price letter", text: "Dear client, from March our plan costs more because..." }],
});
const marketInputs = MarketInputsSchema.parse({
  product: { name: "Desk AI", category: "AI receptionist", sells: "b2b", price: { amount: 99, currency: "USD", period: "monthly" } },
  markets: [{ name: "Texas", kind: "state", countryCode: "US" }, { name: "Kenya", kind: "country", countryCode: "KE" }, { name: "Ontario", kind: "state", countryCode: "CA" }],
  personaCount: 20, horizonMonths: 12,
});
/** A valid input for every model, so each adapter is run through every model it supports. */
export const SAMPLE_INPUTS: Record<ModelType, ExperimentInputs> = { buyer_panel: inputs, idea_test: ideaInputs("b2b"), reaction: reactionInputs, market: marketInputs, ad_test: AD_TEST_INPUTS };
const GENERIC: readonly ModelType[] = ["buyer_panel"];
const inputsFor = (model: ModelType, market: "b2b" | "b2c" = "b2b"): ExperimentInputs => (model === "idea_test" ? ideaInputs(market) : SAMPLE_INPUTS[model]);

/** A run plan as the research layer builds it: approved persona records, evidence, protocol and token cap. */
function planFor(tenantId: string, modelType: ModelType, inp: ExperimentInputs = inputsFor(modelType), personas = panelView(inp).personaCount): RunPlan {
  const groups = spread(personas, segmentsFor(audience, panelView(inp)));
  const groupOf = (i: number) => { let n = i; for (const g of groups) { if (n < g.count) return g.name; n -= g.count; } return groups[0].name; };
  return {
    tenantId, modelType, brief: BRIEF, audience, inputs: inp,
    focusGroup: {
      groups,
      personas: Array.from({ length: personas }, (_, i) => ({
        key: `P${String(i + 1).padStart(2, "0")}`, segment: groupOf(i), label: `Persona ${i + 1}`, role: i % 2 ? "Office manager" : "Practice owner",
        demographics: { ageBand: "35–50", location: "Texas", companySize: "11–50", industry: "Dental clinics" }, income: "$70k–$110k a year",
        needs: ["Fewer missed calls"], habits: ["Asks peers"], objections: ["Price"], evidenceRefs: ["E1"],
      })),
    },
    evidence: [{ ref: "E1", title: "Dental practice market report", snippet: "", kind: "web", publishedAt: "2026-10-01" }, { ref: "E2", title: "Your sales history", snippet: "", kind: "business_data", publishedAt: null }],
    grounding: [],
    protocol: protocolFor(panelView(inp), personas),
    limits: { maxTokens: 400_000 },
  };
}

/** A clock the test moves by hand, so a run finishes without waiting. */
function clock() { let t = Date.UTC(2026, 11, 4, 12); return { now: () => t, advance: (ms: number) => { t += ms; } }; }

async function runToEnd(e: ResearchEngine, c: ReturnType<typeof clock>, tenantId: string, model: ModelType, market: "b2b" | "b2c" = "b2b") {
  const id = await e.createExperiment(planFor(tenantId, model, inputsFor(model, market)));
  const ref = { tenantId, experimentId: id };
  await e.run(ref);
  const seen: { status: string; percent: number }[] = [];
  for (let i = 0; i < 200; i++) {
    const s = await e.getStatus(ref);
    seen.push(s);
    if (s.status === "complete" || s.status === "failed") break;
    c.advance(5_000);
  }
  return { ref, seen };
}

for (const [key, factory] of Object.entries(ENGINE_FACTORIES)) {
  describe(`research engine adapter: ${key}`, () => {
    const c = clock();
    // HTTP adapters talk to an in-memory engine service on the same clock; the mock ignores it.
    const svc = fakeEngineService({ now: c.now });
    // TinyTroupe has its own local fake engine (started above, reached through the environment).
    const optionsFor = (k: string): EngineOptions => (k === "mock" || k === "tinytroupe" ? {} : k === "concordia" ? { fetch: svc.fetch, url: svc.url, token: svc.token } : fakeEngineOptions());
    const engine = factory({ now: c.now, ...optionsFor(key) });

    it("declares at least one research model, all of them real ones", () => {
      expect(engine.modelTypes.length).toBeGreaterThan(0);
      for (const m of engine.modelTypes) expect(MODEL_TYPES).toContain(m);
    });

    for (const model of engine.modelTypes) {
      it(`${model}: runs through its stages in order and returns a valid ResearchResult`, async () => {
        const tenantId = randomUUID();
        const { ref, seen } = await runToEnd(engine, c, tenantId, model);
        expect(seen.at(-1)!.status).toBe("complete");
        expect(seen.at(-1)!.percent).toBe(100);
        // Never backwards: stage order and percent only go up.
        for (let i = 1; i < seen.length; i++) {
          expect(STATUSES.indexOf(seen[i].status as never)).toBeGreaterThanOrEqual(STATUSES.indexOf(seen[i - 1].status as never));
          expect(seen[i].percent).toBeGreaterThanOrEqual(seen[i - 1].percent);
        }
        for (const s of seen) { expect(s.percent).toBeGreaterThanOrEqual(0); expect(s.percent).toBeLessThanOrEqual(100); }
        expect(new Set(seen.map((s) => s.status)).size).toBeGreaterThan(2);

        const out = await engine.getResults(ref);
        const raw = out.result;
        const v = validateResult(raw);
        expect(v.ok ? [] : v.issues).toEqual([]);
        const r = ResearchResultSchema.parse(raw);
        expect(r.runMetadata.modelType).toBe(model);
        expect(r.runMetadata.engine).toBe(engine.key);
        expect(r.runMetadata.personaCount).toBe(panelView(inputsFor(model)).personaCount);
        expect(!!r.ideaTest).toBe(model === "idea_test");
        if (GENERIC.includes(model) || model === "idea_test") {
          // Scores are per option when options were given (per tested price for an Idea test).
          const options = model === "idea_test" ? ideaInputs("b2b").pricing.pricePoints.map((p) => priceLabel(p, "USD", "subscription_monthly")) : inputs.options;
          expect(r.scores.map((s) => s.label)).toEqual(expect.arrayContaining(options));
          expect(r.scores.every((s) => s.kind === "option")).toBe(true);
          expect(r.buyerProfile!.jobTitles.length).toBeGreaterThan(0);
        }
        if (model === "reaction") {
          const x = SAMPLE_INPUTS.reaction as ReactionInputs;
          expect(r.buyerProfile).toBeNull();
          expect(r.reaction!.groups.map((g) => g.label)).toEqual(x.stakeholders.map((g) => g.label));
          expect(r.reaction!.timeline).toHaveLength(x.rounds + 1);
          expect(r.scores.map((s) => s.label)).toEqual(x.stakeholders.map((g) => g.label));
          expect(r.reaction!.competitorResponses.map((c) => c.competitor)).toEqual(["Smile Desk"]);
        }
        if (model === "market") {
          const x = SAMPLE_INPUTS.market as MarketInputs;
          expect(r.market!.markets.map((m) => m.name).sort()).toEqual(x.markets.map((m) => m.name).sort());
          expect(r.market!.markets.map((m) => m.rank)).toEqual([1, 2, 3]);
          expect(r.market!.horizonMonths).toBe(12);
          for (const m of r.market!.markets) expect(m.reasons.length).toBeGreaterThan(0);
          expect(r.buyerProfile!.locations.length).toBeGreaterThan(0);
        }
        if (model === "ad_test") {
          expect(r.scores.map((s) => s.label)).toEqual(expect.arrayContaining(AD_TEST_INPUTS.ads.map((a) => a.name)));
          expect(r.adTest!.ads.map((a) => a.adId).sort()).toEqual(AD_TEST_INPUTS.ads.map((a) => a.id).sort());
          expect(r.adTest!.shortlist.length).toBeGreaterThanOrEqual(2);
          expect(r.adTest!.shortlist.length).toBeLessThanOrEqual(3);
          expect(r.adTest!.rewrites.length).toBeLessThanOrEqual(3);
          expect(r.adTest!.goal).toBe("sign_ups");
          expect(r.buyerProfile!.jobTitles.length).toBeGreaterThan(0);
        } else expect(r.adTest).toBeUndefined();
        // The run protocol, the same for every engine: all five stages, every persona alone first, the critic, interviews.
        const plan = planFor(tenantId, model);
        const t = checkTranscript(out.transcript, { personaKeys: plan.focusGroup.personas.map((p) => p.key), rounds: plan.protocol.rounds });
        expect(t.ok ? [] : t.issues).toEqual([]);
        // It stays under the token cap the business accepted.
        expect(r.runMetadata.tokens.total).toBeLessThanOrEqual(plan.limits.maxTokens);
        // Its stages are the protocol's stages.
        for (const s of seen) if (s.status !== "complete" && s.status !== "queued") expect(PROTOCOL).toContain(s.status);
      });
    }

    if (engine.modelTypes.includes("idea_test")) {
      for (const market of ["b2b", "b2c"] as const) {
        it(`idea_test (${market}): returns a consistent Idea test section`, async () => {
          const { ref } = await runToEnd(engine, c, randomUUID(), "idea_test", market);
          const r = ResearchResultSchema.parse((await engine.getResults(ref)).result);
          const x = r.ideaTest!;
          expect(x.market).toBe(market);
          expect(x.pricing.points.map((p) => p.price)).toEqual(ideaInputs(market).pricing.pricePoints);
          expect(x.pricing.points.map((p) => p.price)).toContain(x.pricing.recommendedPrice);
          expect(x.retention.horizonMonths).toBe(12);
          expect(x.retention.measure).toBe("still_paying");
          expect(x.buyingGroup === null).toBe(market === "b2c");
          if (market === "b2b") expect(x.buyingGroup!.accounts).toBe(4);
          expect(x.featurePriorities.map((f) => f.feature)).toEqual(expect.arrayContaining(["Books straight into the calendar", "Text replies"]));
          expect(x.predictions.recommendedPrice).toBe(x.pricing.recommendedPrice);
        });
      }
    }

    it("returns the same result for the same experiment every time", async () => {
      const { ref } = await runToEnd(engine, c, randomUUID(), engine.modelTypes[0]);
      expect(await engine.getResults(ref)).toEqual(await engine.getResults(ref));
    });

    const generic = engine.modelTypes.find((m) => GENERIC.includes(m));
    it.skipIf(!generic)("scores per segment when no options are given", async () => {
      const tenantId = randomUUID();
      const segIn: Inputs = InputsSchema.parse({ segments: ["Solo practices", "Groups of 3+ clinics"] });
      const p = planFor(tenantId, generic!, segIn);
      const id = await engine.createExperiment({ ...p, focusGroup: { ...p.focusGroup, groups: [{ name: "Solo practices", count: 10 }, { name: "Groups of 3+ clinics", count: 10 }] } });
      const ref = { tenantId, experimentId: id };
      await engine.run(ref);
      c.advance(3_600_000);
      expect((await engine.getStatus(ref)).status).toBe("complete");
      const r = ResearchResultSchema.parse((await engine.getResults(ref)).result);
      expect(r.scores.map((s) => s.kind)).toEqual(["segment", "segment"]);
      expect(r.scores.map((s) => s.label)).toEqual(["Solo practices", "Groups of 3+ clinics"]);
    });

    it("answers not found when another business asks about the run", async () => {
      const { ref } = await runToEnd(engine, c, randomUUID(), engine.modelTypes[0]);
      const other = { ...ref, tenantId: randomUUID() };
      await expect(engine.getStatus(other)).rejects.toBeInstanceOf(EngineNotFound);
      await expect(engine.getResults(other)).rejects.toBeInstanceOf(EngineNotFound);
      await expect(engine.run(other)).rejects.toBeInstanceOf(EngineNotFound);
      await expect(engine.getStatus({ ...ref, experimentId: "nonsense" })).rejects.toBeInstanceOf(EngineNotFound);
    });

    it("refuses results before the run is complete", async () => {
      const tenantId = randomUUID();
      const id = await engine.createExperiment(planFor(tenantId, engine.modelTypes[0]));
      await engine.run({ tenantId, experimentId: id });
      await expect(engine.getResults({ tenantId, experimentId: id })).rejects.toThrow();
    });

    it("cancel is safe to call more than once and after the end", async () => {
      const { ref } = await runToEnd(engine, c, randomUUID(), engine.modelTypes[0]);
      await engine.cancel(ref);
      await engine.cancel(ref);
    });

    it("what a business sees never names the engine, its commit, the LLM model or our cost", async () => {
      const { ref } = await runToEnd(engine, c, randomUUID(), engine.modelTypes[0]);
      const view = businessView(ResearchResultSchema.parse((await engine.getResults(ref)).result));
      expect(view.runMetadata).not.toHaveProperty("engine");
      expect(view.runMetadata).not.toHaveProperty("engineCommit");
      expect(view.runMetadata).not.toHaveProperty("llmModel");
      expect(view.runMetadata).not.toHaveProperty("cost");
      expect(JSON.stringify(view)).not.toMatch(ENGINE_NAMES);
    });
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;

describe("ResearchResult validation", () => {
  async function good() {
    const c = clock();
    const e = ENGINE_FACTORIES.mock({ now: c.now });
    const { ref } = await runToEnd(e, c, randomUUID(), "buyer_panel");
    return structuredClone((await e.getResults(ref)).result) as J;
  }
  const issues = (raw: unknown) => { const v = validateResult(raw); return v.ok ? [] : v.issues; };

  it("accepts a good result", async () => { expect(issues(await good())).toEqual([]); });

  it.each([
    ["no verdict", (r: J) => { delete r.verdict; }],
    ["a two-sentence verdict", (r: J) => { r.verdict = "It works. Mostly."; }],
    ["confidence without reasons", (r: J) => { r.confidence.reasons = []; }],
    ["an unknown confidence level", (r: J) => { r.confidence.level = "certain"; }],
    ["a score over 100", (r: J) => { r.scores[0].score = 140; }],
    ["no persona reactions", (r: J) => { r.personaReactions = []; }],
    ["recommendations out of rank order", (r: J) => { r.recommendations.reverse(); r.recommendations[0].rank = 2; }],
    ["objections with a gap in the ranking", (r: J) => { r.objections[0].rank = 3; }],
    ["a javascript: evidence link", (r: J) => { r.evidence[0].url = "javascript:alert(1)"; }],
    ["a buyer profile without job titles", (r: J) => { r.buyerProfile.jobTitles = []; }],
    ["a company size range the wrong way round", (r: J) => { r.buyerProfile.companySize = { minEmployees: 50, maxEmployees: 10, label: "x" }; }],
    ["tokens that don't add up", (r: J) => { r.runMetadata.tokens.total += 1; }],
    ["no evidence", (r: J) => { r.evidence = []; }],
    ["an unknown research model", (r: J) => { r.runMetadata.modelType = "astrology"; }],
  ])("rejects %s", async (_label, spoil) => {
    const r = await good();
    spoil(r);
    expect(issues(r).length).toBeGreaterThan(0);
  });

  it("strips control and direction-override characters an engine sends", async () => {
    const r = await good();
    r.personaReactions[0].quote = "Fine‮ by me\u0007";
    const v = validateResult(r);
    expect(v.ok && v.result.personaReactions[0].quote).toBe("Fine by me");
  });
});

describe("mock engine: Reaction and Market", () => {
  it("never claims a figure-based reason: demo market reasons are all AI judgement", async () => {
    const c = clock();
    const e = ENGINE_FACTORIES.mock({ now: c.now });
    const { ref } = await runToEnd(e, c, randomUUID(), "market");
    const r = ResearchResultSchema.parse((await e.getResults(ref)).result);
    const bases = r.market!.markets.flatMap((m) => [...m.reasons.map((x) => x.basis), ...Object.values(m.dimensions).map((d) => d.basis), ...m.economicRisks.map((x) => x.basis)]);
    expect(new Set(bases)).toEqual(new Set(["ai_judgement"]));
    expect(r.market!.markets.every((m) => m.figures.length === 0)).toBe(true);
    expect(r.confidence.level).toBe("low");
  });

  it("has no buyer profile for a consumer product", async () => {
    const c = clock();
    const e = ENGINE_FACTORIES.mock({ now: c.now });
    const b2c = MarketInputsSchema.parse({ ...marketInputs, product: { ...marketInputs.product, sells: "b2c" } });
    const tenantId = randomUUID();
    const id = await e.createExperiment(planFor(tenantId, "market", b2c));
    c.advance(3_600_000);
    const r = ResearchResultSchema.parse((await e.getResults({ tenantId, experimentId: id })).result);
    expect(r.buyerProfile).toBeNull();
  });

  it("keeps the engine id small: seed documents are not carried in it", async () => {
    const e = ENGINE_FACTORIES.mock();
    const big = ReactionInputsSchema.parse({ ...reactionInputs, seedDocuments: [{ title: "Long", text: "x".repeat(20_000) }] });
    const id = await e.createExperiment(planFor(randomUUID(), "reaction", big, 20));
    expect(id.length).toBeLessThan(4000);
  });
});
