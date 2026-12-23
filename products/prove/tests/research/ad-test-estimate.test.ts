import { describe, it, expect } from "vitest";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { CRITIQUE_WEIGHTS, GOAL_WEIGHTS, critiqueScore, estimateAdTest, overallScore } from "@/products/prove/research/ad-test";
import { AD_DIMENSIONS, AD_GOALS, AD_RUBRIC, AdTestInputsSchema } from "@/products/prove/research/types";

const ads = (n: number, format: "text" | "image" = "text") => Array.from({ length: n }, (_, i) => ({
  id: `ad${i}`, name: `Ad ${i}`, format, headline: "A headline", ...(format === "image" ? { imageAssetId: "00000000-0000-4000-8000-000000000001" } : {}),
}));
const inputs = (o: Record<string, unknown> = {}) => AdTestInputsSchema.parse({ goal: "clicks", ads: ads(4), ...o });

describe("Ad test goal weights", () => {
  it("weights rows sum to 1 and cover every dimension", () => {
    for (const g of AD_GOALS) {
      expect(Object.keys(GOAL_WEIGHTS[g]).sort()).toEqual([...AD_DIMENSIONS].sort());
      expect(Object.values(GOAL_WEIGHTS[g]).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
    }
    // The engine scenario keeps a copy; this fixture is what its test compares against.
    writeFileSync(path.join(import.meta.dirname, "fixtures/goal-weights.json"), JSON.stringify(GOAL_WEIGHTS, null, 2) + "\n");
  });

  it("clicks favour attention, purchases favour intent and trust", () => {
    expect(GOAL_WEIGHTS.clicks.attention).toBeGreaterThan(GOAL_WEIGHTS.clicks.intent);
    expect(GOAL_WEIGHTS.purchases.intent + GOAL_WEIGHTS.purchases.trust).toBeGreaterThan(0.5);
  });

  it("overallScore of all-100 dims is 100 and of all-0 is 0, clamped", () => {
    const all = (v: number) => Object.fromEntries(AD_DIMENSIONS.map((d) => [d, v])) as never;
    for (const g of AD_GOALS) { expect(overallScore(all(100), g)).toBe(100); expect(overallScore(all(0), g)).toBe(0); expect(overallScore(all(150), g)).toBe(100); }
  });
});

describe("expert critique weights", () => {
  it("cover the rubric, add up to 1, and match the creative spec", () => {
    expect(Object.keys(CRITIQUE_WEIGHTS)).toEqual([...AD_RUBRIC]);
    expect(Object.values(CRITIQUE_WEIGHTS).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
    expect([CRITIQUE_WEIGHTS.hook, CRITIQUE_WEIGHTS.relevance, CRITIQUE_WEIGHTS.clarity, CRITIQUE_WEIGHTS.offer]).toEqual([0.15, 0.15, 0.15, 0.15]);
    // The engine scenario keeps a copy; this fixture is what its test compares against.
    writeFileSync(path.join(import.meta.dirname, "fixtures/critique-weights.json"), JSON.stringify(CRITIQUE_WEIGHTS, null, 2) + "\n");
  });

  it("scores all 5s as 100, all 0s as 0, clamped", () => {
    const all = (v: number) => Object.fromEntries(AD_RUBRIC.map((k) => [k, v])) as never;
    expect(critiqueScore(all(5))).toBe(100);
    expect(critiqueScore(all(0))).toBe(0);
    expect(critiqueScore(all(9))).toBe(100);
    expect(critiqueScore(all(3))).toBe(60);
  });
});

describe("estimateAdTest", () => {
  it("grows with ads, personas and rounds", () => {
    const base = estimateAdTest(inputs()).tokens;
    expect(estimateAdTest(inputs({ ads: ads(8) })).tokens).toBeGreaterThan(base);
    expect(estimateAdTest(inputs({ personaCount: 40 })).tokens).toBeGreaterThan(base);
    expect(estimateAdTest(inputs({ rounds: 3 })).tokens).toBeGreaterThan(base);
    expect(estimateAdTest(inputs(), { personas: 40 }).tokens).toBeGreaterThan(base);
  });

  it("an image ad costs more than the same text ad", () => {
    expect(estimateAdTest(inputs({ ads: ads(4, "image") })).tokens).toBeGreaterThan(estimateAdTest(inputs()).tokens);
  });

  it("is a whole multiple of 1,000 tokens, with a call count", () => {
    const e = estimateAdTest(inputs());
    expect(e.tokens % 1000).toBe(0);
    expect(e.llmCalls).toBeGreaterThan(20 * 4);
  });

  it("the largest Ad test stays under 10 million tokens", () => {
    expect(estimateAdTest(inputs({ ads: ads(20, "image"), personaCount: 50, rounds: 3, groupSize: 4, segments: ["a", "b", "c", "d", "e", "f"] })).tokens).toBeLessThan(10_000_000);
  });
});
