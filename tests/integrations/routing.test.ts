import { describe, it, expect } from "vitest";
import { costPerLead, marginPerLead, DEFAULT_ROUTE, isValidChoice, savings, withDefaults } from "@/modules/integrations/routing";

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
