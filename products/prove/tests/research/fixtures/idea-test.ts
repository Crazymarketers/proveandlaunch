import type { IdeaTestBlockInput } from "@/products/prove/research/models/idea-test/result";

/** A valid Idea test section, B2B or B2C, for schema and mapping tests. */
export function sampleBlock(market: "b2b" | "b2c" = "b2b"): IdeaTestBlockInput {
  return {
    market,
    viability: { rating: "promising", score: 68, summary: "Real demand at the proposed price, held back by setup worries.", demandShare: 0.46, priceFit: "inside" },
    pricing: {
      currency: "USD", model: "subscription_monthly",
      points: [
        { price: 59, purchaseRate: 0.71, revenueIndex: 92, n: 24 },
        { price: 99, purchaseRate: 0.46, revenueIndex: 100, n: 24 },
        { price: 139, purchaseRate: 0.33, revenueIndex: 101, n: 24 },
        { price: 199, purchaseRate: 0.12, revenueIndex: 52, n: 24 },
      ],
      acceptableRange: { low: 65, high: 149 }, optimalPrice: 99, recommendedPrice: 139, recommendedModel: "subscription_monthly",
      modelPreference: { subscription_monthly: 0.5, subscription_annual: 0.2, one_time: 0.15, usage_based: 0.1, per_seat: 0.05, freemium: 0 },
      elasticityNote: "Demand drops sharply above 139.",
    },
    bestCustomers: [{ segment: "Two-site clinics", why: "Miss the most calls and feel it in revenue.", demandShare: 0.62, recommendedPrice: 139 }],
    adoptionBarriers: [{ rank: 1, barrier: "Setup time", frequency: 0.4, severity: "high", whoRaisesIt: "Office managers" }],
    switching: { mainAlternative: "Answering service", averageEffort: 4.5, lockIns: ["Annual contract with the answering service"], triggers: ["A month of missed bookings"] },
    featurePriorities: [{ rank: 1, feature: "Calendar booking", mustHaveShare: 0.8, source: "given" }],
    retention: { horizonMonths: 12, measure: "still_paying", curve: [{ month: 1, share: 0.95 }, { month: 3, share: 0.84 }, { month: 6, share: 0.75 }, { month: 12, share: 0.66 }],
      reasonsToLeave: [{ rank: 1, reason: "Price rise", frequency: 0.3 }] },
    challenge: { demandBefore: 0.54, demandAfter: 0.46, changedMind: 0.15 },
    buyingGroup: market === "b2b" ? {
      accounts: 8, signOff: { approve: 0.375, approveWithConditions: 0.375, reject: 0.25 },
      roles: [
        { role: "user", stance: "yes", topConcern: "Learning it in a busy week", quote: "If it books straight into the calendar, I'm in." },
        { role: "budget_holder", stance: "neutral", topConcern: "Return in the first quarter", quote: "Show me it pays for itself." },
        { role: "decision_maker", stance: "yes", topConcern: "Patient trust", quote: "Patients must never feel brushed off." },
      ],
      blockers: [{ rank: 1, role: "budget_holder", blocker: "No clear payback", frequency: 0.25 }],
      conditions: ["A 30-day trial"], signOffPrice: 99,
    } : null,
    productChanges: [{ rank: 1, change: "Offer done-for-you setup", why: "Setup time was the top barrier.", barrierAddressed: "Setup time" }],
    validationScenarios: [
      { name: "Pricing page test", method: "pricing_page", hypothesis: "139 converts at least 30% as well as 99.", successMetric: "Trial starts", effort: "low", checks: "Price point 139" },
      { name: "Setup interview", method: "interview", hypothesis: "Done-for-you setup removes the top barrier.", successMetric: "8 of 10 say yes", effort: "medium", checks: "Setup time" },
    ],
    predictions: { topObjection: "Setup time", bestSegment: "Two-site clinics", recommendedPrice: 139, expectedDemand: 0.46, expectedSignOff: market === "b2b" ? 0.75 : null, expectedRetentionAtHorizon: 0.66 },
  };
}
