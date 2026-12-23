import { describe, it, expect } from "vitest";
import { IdeaTestInputsSchema, derivePricePoints, PRICING_MODELS } from "@/products/prove/research/models/idea-test/inputs";
import { CreateExperimentSchema, MODEL_TYPES, MODEL_LABELS, panelSize, panelView } from "@/products/prove/research/types";

/** The Idea test's own inputs: the idea's problem, price, alternatives and market, checked before anything is saved. */
const BASE = {
  problem: "Dental clinics lose bookings when nobody answers the phone during busy hours.",
  market: "b2b",
  pricing: { currency: "USD", proposedPrice: 99, model: "subscription_monthly" },
  alternatives: [{ name: "Answering service", kind: "competitor", price: "$250 a month" }],
} as const;
const parse = (o: Record<string, unknown> = {}) => IdeaTestInputsSchema.safeParse({ ...BASE, ...o });

describe("Idea test inputs", () => {
  it("fills in the defaults: 24 personas, a 12-month horizon and four derived price points", () => {
    const r = IdeaTestInputsSchema.parse(BASE);
    expect(r.personaCount).toBe(24);
    expect(r.horizonMonths).toBe(12);
    expect(r.pricing.pricePoints).toEqual([59, 99, 139, 199]);
    expect(r.features).toEqual([]);
    expect(r.rounds).toBe(2);
    expect(r.questions).toEqual([]);
  });

  it("takes 1 to 3 discussion rounds and up to 8 interview questions", () => {
    expect(parse({ rounds: 3 }).success).toBe(true);
    expect(parse({ rounds: 0 }).success).toBe(false);
    expect(parse({ rounds: 4 }).success).toBe(false);
    expect(parse({ questions: Array(9).fill("Would you switch?") }).success).toBe(false);
  });

  it("shows the shared layer its tested prices as the options to compare", () => {
    const v = panelView(IdeaTestInputsSchema.parse({ ...BASE, segments: ["Small clinics"], questions: ["Who signs off?"], rounds: 3 }));
    expect(v).toEqual({ options: ["$59 a month", "$99 a month", "$139 a month", "$199 a month"], segments: ["Small clinics"],
      questions: ["Who signs off?"], personaCount: 24, rounds: 3 });
  });

  it("always tests the proposed price, at 0.6×, 1×, 1.4× and 2×, with sensible price endings", () => {
    expect(derivePricePoints(99)).toEqual([59, 99, 139, 199]);
    expect(derivePricePoints(5)).toEqual([2.99, 5, 6.99, 9.99]);
    expect(derivePricePoints(1500)).toEqual([899, 1500, 2099, 2999]);
    for (const p of [0.5, 1, 3.49, 12, 49, 250, 999_999]) {
      const pts = derivePricePoints(p);
      expect(pts).toContain(p);
      expect(new Set(pts).size).toBe(pts.length);
      expect(pts.length).toBeGreaterThanOrEqual(3);
      for (const x of pts) expect(x).toBeGreaterThan(0);
      expect([...pts].sort((a, b) => a - b)).toEqual(pts);
    }
  });

  it("uses the business's own 3 to 6 prices, sorted, and adds the proposed price if it was left out", () => {
    const r = parse({ pricing: { ...BASE.pricing, pricePoints: [149, 79, 199] } });
    expect(r.success && r.data.pricing.pricePoints).toEqual([79, 99, 149, 199]);
    expect(parse({ pricing: { ...BASE.pricing, pricePoints: [79, 99] } }).success).toBe(false);
    expect(parse({ pricing: { ...BASE.pricing, pricePoints: [1, 2, 3, 4, 5, 6, 7] } }).success).toBe(false);
    expect(parse({ pricing: { ...BASE.pricing, pricePoints: [79, 79, 99] } }).success).toBe(false);
    expect(parse({ pricing: { ...BASE.pricing, pricePoints: [-5, 79, 99] } }).success).toBe(false);
  });

  it("refuses a missing or nonsensical price", () => {
    expect(parse({ pricing: { ...BASE.pricing, proposedPrice: 0 } }).success).toBe(false);
    expect(parse({ pricing: { ...BASE.pricing, proposedPrice: 2_000_000 } }).success).toBe(false);
    expect(parse({ pricing: { ...BASE.pricing, currency: "dollars" } }).success).toBe(false);
    expect(parse({ pricing: { ...BASE.pricing, model: "lifetime_deal" } }).success).toBe(false);
  });

  it("knows the six pricing models", () => {
    expect(PRICING_MODELS).toEqual(["subscription_monthly", "subscription_annual", "one_time", "usage_based", "per_seat", "freemium"]);
  });

  it("always counts doing nothing as an alternative, once", () => {
    const r = IdeaTestInputsSchema.parse(BASE);
    expect(r.alternatives.filter((a) => a.kind === "do_nothing")).toHaveLength(1);
    const own = IdeaTestInputsSchema.parse({ ...BASE, alternatives: [...BASE.alternatives, { name: "Keep missing calls", kind: "do_nothing" }] });
    expect(own.alternatives.filter((a) => a.kind === "do_nothing")).toHaveLength(1);
    expect(own.alternatives.at(-1)!.name).toBe("Keep missing calls");
    expect(parse({ alternatives: [] }).success).toBe(false);
  });

  it("puts B2B personas into buying groups of three", () => {
    expect(parse({ personaCount: 24 }).success).toBe(true);
    const bad = parse({ personaCount: 25 });
    expect(bad.success).toBe(false);
    expect(bad.error?.issues[0].message).toMatch(/multiple of 3/);
    expect(parse({ market: "b2c", personaCount: 25 }).success).toBe(true);
    expect(parse({ personaCount: 9 }).success).toBe(false);
    expect(parse({ personaCount: 63 }).success).toBe(false);
  });

  it("limits the horizon, features and text, and strips control characters", () => {
    expect(parse({ horizonMonths: 9 }).success).toBe(false);
    expect(parse({ features: Array.from({ length: 11 }, (_, i) => `Feature ${i}`) }).success).toBe(false);
    expect(parse({ problem: "short" }).success).toBe(false);
    const r = IdeaTestInputsSchema.parse({ ...BASE, problem: "Clinics\u0007 lose bookings when nobody answers the phone." });
    expect(r.problem).toBe("Clinics lose bookings when nobody answers the phone.");
    expect(parse({ extra: true }).success).toBe(false);
  });
});

describe("the research models", () => {
  it("has Idea test in place of Scenario simulation", () => {
    expect(MODEL_TYPES).toContain("idea_test");
    expect(MODEL_TYPES).not.toContain("scenario_simulation" as never);
    expect(MODEL_LABELS.idea_test.name).toBe("Idea test");
  });

  const brief = "An AI receptionist that answers missed calls for dental clinics and books appointments.";
  const audience = { description: "Owners of independent dental clinics in Texas" };

  it("takes Idea test inputs for an Idea test and the general inputs for the others", () => {
    const idea = CreateExperimentSchema.parse({ modelType: "idea_test", brief, audience, inputs: BASE });
    expect(idea.modelType).toBe("idea_test");
    expect(panelSize(idea.inputs)).toBe(24);
    const panel = CreateExperimentSchema.parse({ modelType: "buyer_panel", brief, audience });
    expect(panelSize(panel.inputs)).toBe(20);
    expect(CreateExperimentSchema.safeParse({ modelType: "idea_test", brief, audience }).success).toBe(false);
    expect(CreateExperimentSchema.safeParse({ modelType: "idea_test", brief, audience, inputs: { options: ["a"] } }).success).toBe(false);
    expect(CreateExperimentSchema.safeParse({ modelType: "scenario_simulation", brief, audience }).success).toBe(false);
  });
});
