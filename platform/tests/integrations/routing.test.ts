import { describe, it, expect } from "vitest";
import { costPerLead, marginPerLead, DEFAULT_ROUTE, effectiveRoute, isValidChoice, overridesOf, PLATFORM_CAPABILITIES, presetOverrides, savings, withDefaults } from "@/platform/integrations/routing";

describe("routing", () => {
  it("prices the design's route as the design does", () => {
    // (0.038 + 0.09 + 0.004 + 0.02) / 0.86, signals at the pricing review's 3.8¢ a company
    const design = withDefaults({ con: "Apollo → Lusha" });
    expect(costPerLead(design)).toBeCloseTo(0.1767, 3);
    expect(marginPerLead(design)).toBe(56);
  });
  it("makes Treg the last contact source by default, adding little cost and some coverage", () => {
    expect(DEFAULT_ROUTE.con).toBe("Apollo → Lusha → treg");
    expect(isValidChoice("con", "Apollo → Lusha → treg")).toBe(true);
    // (0.038 + 0.072 + 0.004 + 0.02) / 0.89
    expect(costPerLead(DEFAULT_ROUTE)).toBeCloseTo(0.1506, 3);
    expect(marginPerLead(DEFAULT_ROUTE)).toBe(62);
  });
  it("only accepts options from the allowed list", () => {
    expect(isValidChoice("con", "Apollo → Lusha")).toBe(true);
    expect(isValidChoice("con", "Evil provider")).toBe(false);
    expect(isValidChoice("__proto__", "x")).toBe(false);
  });
  it("suggests cheaper swaps", () => {
    const s = savings(withDefaults({ con: "Lusha → Apollo", ver: "ZeroBounce", ai: "Claude" }));
    expect(s.map((x) => x.title)).toEqual(["try Apollo before Lusha", "verify with treg", "use OpenAI for drafts"]);
    expect(s.every((x) => x.savesCents > 0)).toBe(true);
  });
});

describe("two levels: platform default and a business's own choices (2026-12-08)", () => {
  it("uses the business's choice, then the platform default, then the built-in default, and skips unknown names", () => {
    expect(effectiveRoute({ con: "Apollo only" }, null)).toEqual({ ...DEFAULT_ROUTE, con: "Apollo only" });
    expect(effectiveRoute({ con: "Apollo only" }, { con: "Lusha → Apollo" }).con).toBe("Lusha → Apollo");
    expect(effectiveRoute({ con: "Some old partner" }, { ver: "Nope" })).toEqual(DEFAULT_ROUTE);
    expect(overridesOf({ ai: "Claude", con: "Unknown" })).toEqual(["ai"]);
  });
  it("keeps calls and texts out of the platform default, and saves only what a preset changes", () => {
    expect(PLATFORM_CAPABILITIES).not.toContain("voice");
    expect(presetOverrides("Standard")).toEqual({});
    expect(presetOverrides("Lowest cost")).toEqual({ con: "Apollo only", ver: "MillionVerifier", ai: "Grok" });
  });
});
