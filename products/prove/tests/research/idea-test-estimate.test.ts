import { describe, it, expect } from "vitest";
import { IdeaTestInputsSchema } from "@/products/prove/research/models/idea-test/inputs";
import { estimateIdeaTest, IDEA_TEST_PROFILE, horizonSteps } from "@/products/prove/research/models/idea-test/estimate";
import "@/products/prove/research/models/idea-test/profile";
import { panelProblem, profileFor, type PlanShape } from "@/products/prove/research/profiles";

const shape = (o: Partial<PlanShape> = {}): PlanShape => ({ personas: 24, groups: 5, rounds: 2, interviews: 3, questions: 0, options: 4, evidence: 10, ...o });

const inputs = (o: Record<string, unknown> = {}) => IdeaTestInputsSchema.parse({
  problem: "Clinics lose bookings when nobody answers the phone.", market: "b2b",
  pricing: { proposedPrice: 99, model: "subscription_monthly" }, alternatives: [{ name: "Answering service", kind: "competitor" }], ...o,
});

describe("Idea test cost estimate", () => {
  it("is a whole number of tokens and LLM calls, for B2B and B2C", () => {
    for (const market of ["b2b", "b2c"]) {
      const e = estimateIdeaTest(inputs({ market }));
      expect(Number.isInteger(e.tokens) && e.tokens > 0).toBe(true);
      expect(Number.isInteger(e.llmCalls) && e.llmCalls > 0).toBe(true);
      expect(e.tokens % 1000).toBe(0);
    }
  });

  it("grows with personas, price points, features and the horizon", () => {
    const base = estimateIdeaTest(inputs());
    expect(estimateIdeaTest(inputs({ personaCount: 48 })).tokens).toBeGreaterThan(base.tokens);
    expect(estimateIdeaTest(inputs({ pricing: { proposedPrice: 99, model: "subscription_monthly", pricePoints: [49, 79, 99, 129, 159, 199] } })).tokens).toBeGreaterThan(base.tokens);
    expect(estimateIdeaTest(inputs({ features: ["Calendar booking", "Text replies"] })).tokens).toBeGreaterThan(base.tokens);
    expect(estimateIdeaTest(inputs({ horizonMonths: 3 })).tokens).toBeLessThan(base.tokens);
  });

  it("uses the approved focus group and the protocol from the run plan when it has one", () => {
    expect(estimateIdeaTest(inputs(), shape({ personas: 48 })).tokens).toBe(estimateIdeaTest(inputs({ personaCount: 48 }), shape({ personas: 48 })).tokens);
    expect(estimateIdeaTest(inputs(), shape({ rounds: 3 })).tokens).toBeGreaterThan(estimateIdeaTest(inputs(), shape({ rounds: 1 })).tokens);
    expect(estimateIdeaTest(inputs(), shape({ interviews: 5, questions: 4 })).tokens).toBeGreaterThan(estimateIdeaTest(inputs(), shape()).tokens);
  });

  it("walks retention through months 1, 3, 6 and 12 up to the horizon", () => {
    expect(horizonSteps(3)).toEqual([1, 3]);
    expect(horizonSteps(6)).toEqual([1, 3, 6]);
    expect(horizonSteps(12)).toEqual([1, 3, 6, 12]);
  });

  it("declares the panel limits: 10 to 60, in threes for B2B", () => {
    expect(IDEA_TEST_PROFILE.panel.min).toBe(10);
    expect(IDEA_TEST_PROFILE.panel.max).toBe(60);
    expect(IDEA_TEST_PROFILE.panel.step(inputs())).toBe(3);
    expect(IDEA_TEST_PROFILE.panel.step(inputs({ market: "b2c" }))).toBe(1);
    expect(IDEA_TEST_PROFILE.estimate).toBe(estimateIdeaTest);
  });

  it("is registered with the shared research layer, which keeps B2B focus groups in threes", () => {
    expect(profileFor("idea_test")).toBe(IDEA_TEST_PROFILE);
    expect(profileFor("idea_test").maxRounds).toBe(3);
    expect(panelProblem("idea_test", 25, inputs())).toMatch(/multiples of 3/);
    expect(panelProblem("idea_test", 24, inputs())).toBeNull();
    expect(panelProblem("idea_test", 25, inputs({ market: "b2c" }))).toBeNull();
    expect(panelProblem("idea_test", 9, inputs({ market: "b2c" }))).toMatch(/at least 10/);
  });
});
