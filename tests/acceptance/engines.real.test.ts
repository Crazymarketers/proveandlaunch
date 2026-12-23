import { describe, it, expect } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENGINE_FACTORIES } from "@/products/prove/research/engine";
import type { ResearchEngine } from "@/products/prove/research/contract";
import { checkTranscript } from "@/products/prove/research/protocol";
import { AdTestInputsSchema, AudienceSchema, MarketInputsSchema, ReactionInputsSchema, validateResult, type ExperimentInputs, type MarketContext, type ModelType, type RunPlan } from "@/products/prove/research/types";
import { IdeaTestInputsSchema } from "@/products/prove/research/models/idea-test/inputs";
import { setAdImageReaderForTests } from "@/products/prove/research/adapters/tinytroupe";
import { testPlan } from "../helpers/research-plan";

/**
 * The brief's acceptance tests (section 11), run for real: the app's own adapters, against engine services that use a
 * real model, with the run plan the research layer would send. Each run's result goes through the same checks as in
 * production (result schema, protocol) and is saved with its timings and token use to ENGINE_ACCEPTANCE_OUT.
 *
 * Off unless ENGINE_ACCEPTANCE=1. ENGINE_ACCEPTANCE_ENGINES picks engines (default all five). Engine URLs come from
 * RESEARCH_<ENGINE>_URL (default the local ports 8101-8105). Engines run in LLM_MODE=local/live: no key is sent from here.
 */
const ON = process.env.ENGINE_ACCEPTANCE === "1";
const OUT = process.env.ENGINE_ACCEPTANCE_OUT ?? join(__dirname, "..", "..", "reviews", "engine-acceptance");
const PORT: Record<string, number> = { tinytroupe: 8101, concordia: 8102, mirofish: 8103, agentsociety: 8104, mesa: 8105 };
const PICK = (process.env.ENGINE_ACCEPTANCE_ENGINES ?? Object.keys(PORT).join(",")).split(",").map((s) => s.trim()).filter(Boolean);
const SIZE = Number(process.env.ENGINE_ACCEPTANCE_PERSONAS ?? 6);
const TENANT = "11111111-1111-4111-8111-111111111111";

const audienceB2B = AudienceSchema.parse({ description: "Owners and managers of independent dental clinics in Texas", industries: ["Dental"], jobTitles: ["Practice owner", "Office manager"], locations: ["Texas"] });
const BRIEF = "An AI receptionist that answers missed calls for dental clinics and books appointments straight into their calendar, for $99 a month.";

/** Ad: two real image creatives and a text ad. */
const AD = AdTestInputsSchema.parse({
  goal: "sign_ups", personaCount: 10, segments: ["Solo practices", "Groups of 3+ clinics"],
  ads: [
    { id: "a1", name: "Calm desk", format: "image", imageAssetId: "00000000-0000-4000-8000-0000000000a1", headline: "Never miss a patient call" },
    { id: "a2", name: "Lost revenue", format: "image", imageAssetId: "00000000-0000-4000-8000-0000000000a2", headline: "Every missed call is a lost booking" },
    { id: "a3", name: "Plain text", format: "text", headline: "Your front desk, covered", body: "AI answers when you can't.", cta: "Start free" },
  ],
});
/** Idea: a B2B offer with buying roles, budgets and competing alternatives. */
const IDEA = IdeaTestInputsSchema.parse({
  problem: "Dental clinics lose bookings when nobody answers the phone during busy hours.", market: "b2b",
  pricing: { proposedPrice: 99, model: "subscription_monthly" },
  alternatives: [{ name: "Answering service", kind: "competitor", price: "$250 a month" }, { name: "Hire a part-time receptionist", kind: "diy", price: "$1,800 a month" }],
  features: ["Books straight into the calendar", "Text replies to missed calls"], personaCount: 12,
});
/** Reaction: an announcement with several stakeholder groups. */
const REACTION = ReactionInputsSchema.parse({
  announcementType: "price_rise", rounds: 3, personaCount: 20,
  stakeholders: [{ kind: "customers", label: "Existing clinics", weight: "high" }, { kind: "employees", label: "Front-desk staff" }, { kind: "media", label: "Dental trade press", weight: "low" }],
  competitors: [{ name: "Smile Desk" }],
  seedDocuments: [{ title: "Price letter", text: "From March the plan goes from $99 to $129 a month because we added calendar booking and 24/7 cover." }],
});
/** Market: two locations with documented figures. */
const MARKET = MarketInputsSchema.parse({
  product: { name: "Desk AI", category: "AI receptionist", sells: "b2b", price: { amount: 99, currency: "USD", period: "monthly" } },
  markets: [{ name: "Kenya", kind: "country", countryCode: "KE" }, { name: "Nigeria", kind: "country", countryCode: "NG" }], personaCount: 20, horizonMonths: 12,
});
const MARKET_CTX: MarketContext = { yearlyUsd: 1188, markets: [
  { name: "Kenya", countryCode: "KE", evidenceId: "E1", affordability: 0.55, figures: [{ indicator: "IT.NET.USER.ZS", label: "Internet users", value: 40, unit: "% of population", year: 2023 }] },
  { name: "Nigeria", countryCode: "NG", evidenceId: "E2", affordability: 0.62, figures: [{ indicator: "IT.NET.USER.ZS", label: "Internet users", value: 45, unit: "% of population", year: 2023 }] },
] };

const CASES: { engine: string; model: ModelType; inputs: ExperimentInputs; extra?: Partial<RunPlan> }[] = [
  { engine: "tinytroupe", model: "ad_test", inputs: AD },
  { engine: "concordia", model: "idea_test", inputs: IDEA },
  { engine: "mirofish", model: "reaction", inputs: REACTION },
  { engine: "agentsociety", model: "market", inputs: MARKET, extra: { market: MARKET_CTX } },
  { engine: "mesa", model: "market", inputs: MARKET, extra: { market: MARKET_CTX } },
];

function planFor(c: (typeof CASES)[number]): RunPlan {
  // Idea and Ad tests take at least 10 people (the app's and the engines' minimum); Idea groups come in threes.
  const personas = c.model === "idea_test" ? Math.max(12, SIZE - (SIZE % 3)) : c.model === "ad_test" ? Math.max(10, SIZE) : c.model === "market" ? SIZE * 2 : SIZE;
  const p = testPlan({ tenantId: TENANT, modelType: c.model, inputs: c.inputs, brief: BRIEF, audience: audienceB2B, personas, maxTokens: 2_000_000, ...(c.extra?.market ? { market: c.extra.market } : {}) });
  if (c.model === "market") p.evidence = [...p.evidence.slice(0, 1), { ref: "E2", title: "World Bank, World Development Indicators: Nigeria", snippet: "Internet users: 45 % of population (2023)", kind: "dataset", publishedAt: null }];
  return p;
}

describe.skipIf(!ON)("real engine acceptance runs", () => {
  mkdirSync(OUT, { recursive: true });
  setAdImageReaderForTests(async (_t, id) => ({ bytes: new Uint8Array(readFileSync(join(__dirname, "assets", id.endsWith("a1") ? "ad-calm-desk.png" : "ad-lost-revenue.png"))), mime: "image/png" }));

  for (const c of CASES.filter((x) => PICK.includes(x.engine))) {
    it(`${c.engine} runs ${c.model} for real and its result passes the app's checks`, async () => {
      const url = process.env[`RESEARCH_${c.engine.toUpperCase()}_URL`] ?? `http://127.0.0.1:${PORT[c.engine]}`;
      const engine: ResearchEngine = ENGINE_FACTORIES[c.engine]({ url, token: process.env.ENGINE_SERVICE_TOKEN, llm: async () => null });
      const plan = planFor(c);
      const started = Date.now();
      const id = await engine.createExperiment(plan);
      const ref = { tenantId: TENANT, experimentId: id };
      await engine.run(ref);
      const phases: { at: number; status: string }[] = [];
      let last = "";
      for (;;) {
        const s = await engine.getStatus(ref);
        if (s.status !== last) phases.push({ at: Date.now() - started, status: (last = s.status) });
        if (s.status === "complete" || s.status === "failed") break;
        await new Promise((r) => setTimeout(r, 5000));
      }
      const summary: Record<string, unknown> = { engine: c.engine, model: c.model, personas: plan.focusGroup.personas.length, rounds: plan.protocol.rounds, phases, wallMs: Date.now() - started };
      if (last === "failed") {
        writeFileSync(join(OUT, `${c.engine}-${c.model}.json`), JSON.stringify({ ...summary, outcome: "failed" }, null, 1));
        throw new Error(`${c.engine} run failed (see the service log)`);
      }
      const out = await engine.getResults(ref);
      const v = validateResult(out.result);
      const t = checkTranscript(out.transcript, { personaKeys: plan.focusGroup.personas.map((p) => p.key), rounds: c.model === "reaction" ? out.result.runMetadata.rounds : 1 });
      writeFileSync(join(OUT, `${c.engine}-${c.model}.json`), JSON.stringify({ ...summary, outcome: v.ok && t.ok ? "passed" : "checks_failed",
        schemaIssues: v.ok ? [] : v.issues, protocolIssues: t.ok ? [] : t.issues, runMetadata: out.result.runMetadata, result: out.result, transcript: out.transcript }, null, 1));
      expect(v.ok ? [] : v.issues).toEqual([]);
      expect(t.ok ? [] : t.issues).toEqual([]);
    });
  }
});
