import { describe, it, expect, beforeAll } from "vitest";
import { mockResult } from "../../../../tests/helpers/mock-result";
import { businessView, type BusinessResult } from "@/products/prove/research/types";
import { simulatedClaimsIn } from "@/products/prove/research/claims";

/**
 * Simulated people are not customers (docs/industry/research/RULES.md, IND-010): the US FTC rule on fake reviews
 * (16 CFR 465) and the UK CAP Code (3.7, substantiation) forbid presenting what an AI persona "said" as a testimonial,
 * or a simulated share as proof. An ad made from research is refused when it quotes a simulated person or states a
 * share of buyers as fact.
 */
const TENANT = "11111111-1111-4111-8111-111111111111";
let r: BusinessResult;
beforeAll(async () => { r = businessView(await mockResult(TENANT, "buyer_panel", 2)); });

describe("simulated claims in ad copy", () => {
  it("finds a simulated person's words used as a quote", () => {
    const quote = r.personaReactions.find((p) => p.quote.split(/\s+/).length >= 8)!.quote;
    const words = quote.split(/\s+/).slice(0, 8).join(" ");
    expect(simulatedClaimsIn(`Customers love it: "${words}"`, r)).toEqual(["quote"]);
  });
  it("finds a share of buyers stated as fact", () => {
    expect(simulatedClaimsIn("72% of clinic owners would switch today", r)).toEqual(["share"]);
    expect(simulatedClaimsIn("Nine in ten buyers said yes", r)).toEqual(["share"]);
  });
  it("leaves the business's own words and real offers alone", () => {
    expect(simulatedClaimsIn("Never miss a call again. 20% off your first month.", r)).toEqual([]);
    expect(simulatedClaimsIn("Answer every call, day or night", r)).toEqual([]);
  });
});
