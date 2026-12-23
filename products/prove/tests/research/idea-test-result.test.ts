import { describe, it, expect } from "vitest";
import { IdeaTestBlockSchema } from "@/products/prove/research/models/idea-test/result";
import { ResearchResultSchema, businessView } from "@/products/prove/research/types";
import { mockEngine } from "@/products/prove/research/adapters/mock";
import { AudienceSchema, InputsSchema } from "@/products/prove/research/types";
import { sampleBlock } from "./fixtures/idea-test";
import { protocolFor } from "@/products/prove/research/profiles";

const check = (b: unknown) => IdeaTestBlockSchema.safeParse(b);
const messages = (b: unknown) => { const r = check(b); return r.success ? [] : r.error.issues.map((i) => i.message); };

/** A complete buyer_panel result from the demo engine, to graft an Idea test section onto. */
async function baseResult() {
  let t = 0; const e = mockEngine({ now: () => t, durationMs: 1 });
  const tenantId = "00000000-0000-4000-8000-000000000001";
  const inputs = InputsSchema.parse({});
  const id = await e.createExperiment({
    tenantId, modelType: "buyer_panel", brief: "An AI receptionist for dental clinics that books appointments.", audience: AudienceSchema.parse({ description: "Dental clinic owners in Texas" }), inputs,
    focusGroup: { groups: [{ name: "Owners", count: 5 }], personas: Array.from({ length: 5 }, (_, k) => ({ key: `P0${k + 1}`, segment: "Owners", label: "Owner", role: "Owner",
      demographics: { ageBand: "40s", location: "Texas", companySize: "11–50", industry: "Dental" }, income: "$90k", needs: [], habits: [], objections: [], evidenceRefs: [] })) },
    evidence: [], grounding: [], protocol: protocolFor(inputs, 5), limits: { maxTokens: 100_000 },
  });
  t = 10;
  return (await e.getResults({ tenantId, experimentId: id })).result;
}

describe("the Idea test results section", () => {
  it("accepts a complete B2B and B2C section", () => {
    expect(check(sampleBlock("b2b")).success).toBe(true);
    expect(check(sampleBlock("b2c")).success).toBe(true);
  });

  it("refuses pricing model shares that don't add up to 1", () => {
    const b = sampleBlock(); b.pricing.modelPreference.freemium = 0.2;
    expect(messages(b)).toContain("Pricing model shares must add up to 1");
  });

  it("only recommends a price that was tested, and the prediction matches it", () => {
    const b = sampleBlock(); b.pricing.recommendedPrice = 120; b.predictions.recommendedPrice = 120;
    expect(messages(b)).toContain("The recommended price must be one of the tested prices");
    const c = sampleBlock(); c.predictions.recommendedPrice = 99;
    expect(messages(c)).toContain("The prediction must match the recommended price");
  });

  it("refuses price points out of order or repeated", () => {
    const b = sampleBlock(); b.pricing.points[1].price = 59;
    expect(messages(b)).toContain("Price points must be different and in order");
  });

  it("refuses a retention curve that rises, goes back in time or stops short of the horizon", () => {
    const up = sampleBlock(); up.retention.curve[2].share = 0.9;
    expect(messages(up)).toContain("Retention must go forward in time and never rise");
    const back = sampleBlock(); back.retention.curve[2].month = 2;
    expect(messages(back)).toContain("Retention must go forward in time and never rise");
    const short = sampleBlock(); short.retention.curve = short.retention.curve.slice(0, 3); short.predictions.expectedRetentionAtHorizon = 0.75;
    expect(messages(short)).toContain("Retention must end at the horizon");
  });

  it("needs the buying group for B2B, and none for B2C", () => {
    const b2b = sampleBlock("b2b"); b2b.buyingGroup = null;
    expect(messages(b2b)).toContain("A B2B idea test needs its buying group");
    const b2c = sampleBlock("b2c"); b2c.buyingGroup = sampleBlock("b2b").buyingGroup;
    expect(messages(b2c)).toContain("A B2C idea test has no buying group");
  });

  it("checks the sign-off shares and the three roles", () => {
    const b = sampleBlock(); b.buyingGroup!.signOff.reject = 0.5;
    expect(messages(b)).toContain("Sign-off shares must add up to 1");
    const r = sampleBlock(); r.buyingGroup!.roles[2].role = "user";
    expect(messages(r)).toContain("Each buying role once");
  });

  it("refuses ranked lists with gaps", () => {
    const b = sampleBlock(); b.adoptionBarriers[0].rank = 2;
    expect(messages(b)).toContain("Must be ranked 1, 2, 3...");
  });
});

describe("the standard result with an Idea test section", () => {
  it("is required for an Idea test and refused for other models", async () => {
    const base = await baseResult();
    expect(ResearchResultSchema.safeParse(base).success).toBe(true);
    const ideaNoBlock = { ...base, runMetadata: { ...base.runMetadata, modelType: "idea_test" } };
    expect(ResearchResultSchema.safeParse(ideaNoBlock).success).toBe(false);
    const idea = { ...ideaNoBlock, ideaTest: sampleBlock() };
    expect(ResearchResultSchema.safeParse(idea).success).toBe(true);
    expect(ResearchResultSchema.safeParse({ ...base, ideaTest: sampleBlock() }).success).toBe(false);
  });

  it("is kept whole in what the business sees", async () => {
    const base = await baseResult();
    const r = ResearchResultSchema.parse({ ...base, runMetadata: { ...base.runMetadata, modelType: "idea_test" }, ideaTest: sampleBlock() });
    const v = businessView(r);
    expect(v.ideaTest).toEqual(r.ideaTest);
    expect(JSON.stringify(v)).not.toMatch(/concordia|"engine"|llmModel|amountCents/i);
  });
});
