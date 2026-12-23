import type { IdeaTestInputs } from "@/products/prove/research/models/idea-test/inputs";
import { horizonSteps } from "@/products/prove/research/models/idea-test/estimate";

/**
 * What the Concordia idea_test scenario hands back (its JSON, snake_case), built from the inputs with fixed numbers, so the
 * adapter's mapping can be tested without Python or an LLM. Keep in step with engines/concordia/service/scenarios/idea_test.py.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function fakeIdeaTestAnswer(i: IdeaTestInputs, o: { partial?: boolean } = {}): any {
  const pts = i.pricing.pricePoints;
  const rates = pts.map((_, k) => Math.max(0.05, Math.round((0.8 - k * 0.2) * 100) / 100));
  const at = rates[pts.indexOf(i.pricing.proposedPrice)];
  const revenue = pts.map((p, k) => Math.round(((p * rates[k]) / (i.pricing.proposedPrice * at)) * 100));
  const bestIdx = revenue.indexOf(Math.max(...revenue));
  const curve = horizonSteps(i.horizonMonths).map((month, k) => ({ month, share: Math.round((0.9 - k * 0.08) * 100) / 100 }));
  const b2b = i.market === "b2b";
  const personas = Array.from({ length: Math.min(i.personaCount, 12) }, (_, k) => ({
    id: `P${String(k + 1).padStart(2, "0")}`, segment: k % 2 ? "Solo clinics" : "Two-site clinics",
    role: b2b ? ["user", "budget_holder", "decision_maker"][k % 3] : null,
    summary: "Runs a busy clinic and misses calls at lunchtime.", first_reaction: "Interesting if it books straight into our calendar.",
    final_stance: k % 3 === 0 ? "no" : "yes", final_position: "Would try it for a month.", quote: "Every missed call is a lost patient.",
    objections: ["Setup time"],
  }));
  return {
    version: 1, scenario: "idea_test", market: i.market, persona_count: i.personaCount, partial: !!o.partial,
    stages_completed: o.partial ? ["building_personas", "individual_evaluation"] : ["building_personas", "individual_evaluation", "group_discussion", "adversarial_review", "interviews", "synthesising"],
    meta: { llm_model: "fake-model", upstream_commit: "702998f57da71f87bf4e607abc1325ee51cca21f" },
    personas,
    aggregates: {
      demand: { share_before: Math.min(1, at + 0.1), share_after: at, changed_mind: 0.1,
        by_segment: [{ segment: "Two-site clinics", share: 0.6, n: 6 }, { segment: "Solo clinics", share: 0.3, n: 6 }] },
      pricing: {
        points: pts.map((price, k) => ({ price, purchase_rate: rates[k], revenue_index: revenue[k], n: i.personaCount })),
        acceptable_range: { low: pts[0], high: pts[pts.length - 2] }, optimal_price: i.pricing.proposedPrice,
        recommended_price: pts[bestIdx], price_fit: "inside",
        model_preference: { subscription_monthly: 0.5, subscription_annual: 0.2, one_time: 0.2, usage_based: 0.1, per_seat: 0, freemium: 0 },
        recommended_model: "subscription_monthly",
      },
      switching: { main_alternative: i.alternatives[0].name, average_effort: 4.2, lock_ins: ["Annual contract"], triggers: ["A price rise from the current provider"] },
      features: (i.features.length ? i.features : ["Fast setup"]).map((feature, k) => ({ feature, must_have_share: Math.round((0.8 - k * 0.1) * 100) / 100, source: i.features.length ? "given" : "named_by_buyers" })),
      retention: { measure: i.pricing.model === "one_time" ? "still_using" : "still_paying", curve, reasons_to_leave: [{ reason: "Price rise", frequency: 0.3 }, { reason: "Stopped seeing results", frequency: 0.2 }] },
      barriers: [{ barrier: "Setup time", frequency: 0.5, severity: "high", who: "Office managers" }, { barrier: "Patient trust", frequency: 0.3, severity: "medium", who: "Owners" }],
      objections: [{ label: "Setup time", detail: "Can't spare staff for a long setup.", frequency: 0.5, severity: "high" }, { label: "Price", detail: "Compared with a part-time hire.", frequency: 0.4, severity: "medium" }],
      themes: [{ label: "Missed calls cost real money", detail: "Most could name lost bookings last month.", frequency: 0.7, severity: "high" }],
      buying_group: b2b ? {
        accounts: i.personaCount / 3, sign_off: { approve: 0.5, approve_with_conditions: 0.25, reject: 0.25 },
        roles: [
          { role: "user", stance: "yes", top_concern: "Learning it", quote: "I'd use it every day." },
          { role: "budget_holder", stance: "neutral", top_concern: "Payback", quote: "Show me the return." },
          { role: "decision_maker", stance: "yes", top_concern: "Patient trust", quote: "Patients must never feel brushed off." },
        ],
        blockers: [{ role: "budget_holder", blocker: "No clear payback", frequency: 0.25 }], conditions: ["A 30-day trial"], sign_off_price: pts[0],
      } : null,
      viability: { rating: "promising", score: 66 },
    },
    written: {
      verdict: "Promising at the proposed price, if setup is made painless.",
      viability_summary: "Half the panel would buy, held back mainly by setup time.",
      elasticity_note: "Demand falls steadily as the price rises.",
      best_customers: [{ segment: "Two-site clinics", why: "Miss the most calls." }],
      product_changes: [{ change: "Offer done-for-you setup", why: "Setup time was the top barrier.", barrier_addressed: "Setup time" }],
      recommendations: [{ change: "Lead with a payback figure", why: "Budget holders asked for it.", expected_impact: "high" }],
      validation_scenarios: [
        { name: "Pricing page test", method: "pricing_page", hypothesis: "The recommended price earns the most.", success_metric: "Revenue per visitor", effort: "low", checks: "Recommended price" },
        { name: "Setup interviews", method: "interview", hypothesis: "Done-for-you setup removes the top barrier.", success_metric: "8 of 10 say yes", effort: "medium", checks: "Setup time" },
      ],
      confidence_reasons: ["Answers were consistent across segments."],
    },
    buyer_profile: {
      industries: ["Dental clinics"], company_size: { min_employees: 5, max_employees: 50, label: "5–50" }, locations: ["Texas"],
      job_titles: ["Practice owner", "Office manager"], signals: [{ kind: "hiring", detail: "Hiring receptionists" }],
    },
  };
}
