import { describe, it, expect, vi } from "vitest";

vi.mock("@/app/marketing/research/actions", () => ({ uploadAdImageAction: vi.fn() }));

import { blankInputs, checkInputs, startingInputs, type Inputs } from "@/app/marketing/research/new/ModelInputs";
import { RESEARCH_MODELS } from "@/products/prove/research/models";

/**
 * A new experiment's starting numbers must pass the wizard's own checks on every plan, so nobody is stopped by an
 * error about a number they never typed. Found in live QA 2026-12-09: the Market test started at 40 people per market,
 * but a Growth plan (50 personas) shared across the minimum 2 markets allows only 25.
 */

const filled = (key: (typeof RESEARCH_MODELS)[number]["key"], i: Inputs): Inputs => ({
  ...i,
  problem: "Missed recalls", price: "99", product: "Recall app", category: "Software",
  markets: [{ name: "Kenya", kind: "country", countryCode: "KE" }, { name: "Ghana", kind: "country", countryCode: "GH" }],
  ads: i.ads.map((a, n) => ({ ...a, headline: `Headline ${n + 1}`, body: "Body text" })),
  ...(key === "reaction" ? { stakeholders: [{ kind: "customers", label: "Customers" }] } : {}),
});

describe("startingInputs", () => {
  for (const maxPersonas of [40, 50, 75, 250]) {
    it(`gives a Market test a people-per-market number its plan allows (max ${maxPersonas} personas, 2 markets)`, () => {
      const i = startingInputs("market", { maxPersonas, maxRounds: 3 });
      const err = checkInputs("market", filled("market", i), { personas: maxPersonas, rounds: 3, ads: 5 });
      expect(err ?? "").not.toMatch(/people per market/);
    });
  }

  it("keeps the usual starting numbers when the plan allows them", () => {
    expect(startingInputs("idea", { maxPersonas: 100, maxRounds: 3 })).toMatchObject({ personas: 24, rounds: 2 });
    expect(startingInputs("market", { maxPersonas: 200, maxRounds: 3 })).toMatchObject({ personas: 40, rounds: 1 });
  });

  it("never goes above the plan's personas or rounds", () => {
    for (const m of RESEARCH_MODELS) {
      const i = startingInputs(m.key, { maxPersonas: 15, maxRounds: 1 });
      expect(i.personas).toBeLessThanOrEqual(15);
      expect(i.rounds).toBeLessThanOrEqual(1);
    }
  });

  it("starts from an otherwise blank form", () => {
    const strip = ({ personas, rounds, ...rest }: Inputs) => { void personas; void rounds; return rest; };
    expect(strip(startingInputs("ad", { maxPersonas: 50, maxRounds: 3 }))).toEqual(strip(blankInputs()));
  });
});
