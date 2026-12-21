/**
 * Demo Idea test section for the mock engine: made-up but internally consistent numbers (shares add up, the recommended
 * price is a tested one, retention never rises), so the results screens can be built before Concordia runs. The mock
 * marks the whole result as demo data.
 */
import { RECURRING, PRICING_MODELS, priceLabel, type PricingModel } from "./inputs";
import { horizonSteps } from "./estimate";
import type { IdeaTestBlockInput } from "./result";

/** The Idea test's demo state. */
export type IdeaDemoState = {
  mk: "b2b" | "b2c"; cur: string; pm: PricingModel; u?: string; pp: number; pts: number[]; h: 3 | 6 | 12;
  f: string[]; alt: string[];
};
type Rng = { next: () => number; int: (lo: number, hi: number) => number; pick: <T>(xs: readonly T[]) => T; shuffle: <T>(xs: readonly T[]) => T[] };

const r2 = (v: number) => Math.round(v * 100) / 100;
const BARRIERS = [
  { barrier: "Setup takes too long", severity: "high", who: "Office managers" },
  { barrier: "Not sure it beats what they use now", severity: "high", who: "Owners" },
  { barrier: "Price hard to justify before seeing results", severity: "medium", who: "Budget holders" },
  { barrier: "Worried about being locked in", severity: "medium", who: "Decision makers" },
  { barrier: "Staff would need training", severity: "low", who: "Day-to-day users" },
] as const;
const LEAVE = ["Price went up", "Stopped seeing results", "A cheaper option came along", "Too much effort to keep using", "Business got quieter"];
const NAMED_FEATURES = ["Works with current tools", "Simple monthly reports", "Fast setup", "Text message replies", "Mobile app"];

/** Splits 1 into n shares that add up to exactly 1 (to the cent), weighted towards the first. */
function shares(r: Rng, n: number, lead: number): number[] {
  const w = Array.from({ length: n }, (_, i) => (i === 0 ? lead : r.next() * (1 - lead)));
  const total = w.reduce((a, b) => a + b, 0);
  const s = w.map((x) => r2(x / total));
  s[0] = r2(1 - s.slice(1).reduce((a, b) => a + b, 0));
  return s;
}

/** Builds a plausible Idea test result for the demo engine, from a seeded random source. */
export function demoIdeaTest(x: IdeaDemoState, r: Rng, ctx: { personaCount: number; segments: string[]; topObjection: string }): IdeaTestBlockInput {
  // Willingness to pay centred near the proposed price, with demand falling as price rises.
  const centre = x.pp * (0.8 + r.next() * 0.7);
  const rate = (p: number) => r2(Math.max(0.02, Math.min(0.95, 1 / (1 + Math.exp(((p - centre) / centre) * 4)))));
  const rates = x.pts.map(rate);
  const atProposed = rates[x.pts.indexOf(x.pp)];
  const revenue = x.pts.map((p, i) => Math.round(((p * rates[i]) / (x.pp * atProposed)) * 100));
  const low = Math.round(centre * 0.55 * 100) / 100, high = Math.round(centre * 1.45 * 100) / 100;
  const inRange = x.pts.map((p, i) => ({ p, i })).filter(({ p }) => p >= low && p <= high);
  const pool = inRange.length ? inRange : x.pts.map((p, i) => ({ p, i }));
  const best = pool.reduce((a, b) => (revenue[b.i] > revenue[a.i] ? b : a));
  const priceFit = x.pp < low ? "below" : x.pp > high ? "above" : "inside";

  const recurring = RECURRING.includes(x.pm);
  const curve = horizonSteps(x.h).reduce<{ month: number; share: number }[]>((acc, month) => {
    const prev = acc.at(-1)?.share ?? 1;
    acc.push({ month, share: r2(prev * (0.82 + r.next() * 0.15)) });
    return acc;
  }, []);
  const prefs = shares(r, PRICING_MODELS.length, 0.35);
  const order = [x.pm, ...PRICING_MODELS.filter((m) => m !== x.pm)];
  const modelPreference = Object.fromEntries(order.map((m, i) => [m, prefs[i]])) as Record<PricingModel, number>;
  const demandBefore = r2(Math.min(0.95, atProposed + 0.05 + r.next() * 0.1));
  const segs = ctx.segments.length ? ctx.segments : ["Your main market"];
  const bestSegment = segs[0];
  const accounts = Math.max(1, Math.floor(ctx.personaCount / 3));
  const approve = r2(0.2 + r.next() * 0.3), conditional = r2(0.2 + r.next() * 0.25);
  const signOff = { approve, approveWithConditions: conditional, reject: r2(1 - approve - conditional) };
  const barriers = r.shuffle(BARRIERS).slice(0, 4).map((b, i) => ({ rank: i + 1, barrier: b.barrier, frequency: r2(0.55 - i * 0.1), severity: b.severity, whoRaisesIt: b.who }));
  const features = (x.f.length ? x.f.map((f) => ({ f, source: "given" as const })) : NAMED_FEATURES.map((f) => ({ f, source: "named_by_buyers" as const })))
    .map((y) => ({ ...y, s: r2(0.3 + r.next() * 0.6) })).sort((a, b) => b.s - a.s).slice(0, 10)
    .map((y, i) => ({ rank: i + 1, feature: y.f, mustHaveShare: y.s, source: y.source }));
  const score = Math.round(40 + atProposed * 50 + (priceFit === "inside" ? 10 : 0));
  const rating = score >= 80 ? "strong" : score >= 65 ? "promising" : score >= 50 ? "needs_changes" : "weak";
  const label = (p: number) => priceLabel(p, x.cur, x.pm, x.u);

  return {
    market: x.mk,
    viability: { rating, score: Math.min(100, score), summary: `Demo data: ${Math.round(atProposed * 100)}% would buy at ${label(x.pp)}, and the main worry is ${barriers[0].barrier.toLowerCase()}.`, demandShare: atProposed, priceFit },
    pricing: {
      currency: x.cur, model: x.pm,
      points: x.pts.map((p, i) => ({ price: p, purchaseRate: rates[i], revenueIndex: revenue[i], n: ctx.personaCount })),
      acceptableRange: { low, high }, optimalPrice: x.pts.reduce((a, b) => (Math.abs(b - centre) < Math.abs(a - centre) ? b : a)),
      recommendedPrice: best.p, recommendedModel: order[0], modelPreference,
      elasticityNote: `Demand falls fastest between ${label(x.pts[Math.max(0, x.pts.length - 2)])} and ${label(x.pts.at(-1)!)}.`,
    },
    bestCustomers: segs.slice(0, 3).map((segment, i) => ({ segment, why: i === 0 ? "Feels the problem most often and has budget for it." : "Interested, but wants proof first.", demandShare: r2(Math.max(0.05, atProposed + 0.15 - i * 0.12)), recommendedPrice: best.p })),
    adoptionBarriers: barriers,
    switching: {
      mainAlternative: x.alt[0] ?? "Doing nothing", averageEffort: Math.round((3 + r.next() * 5) * 10) / 10,
      lockIns: ["Contract with their current provider", "Staff used to the current way"], triggers: ["A month of lost sales", "Their current provider raising prices"],
    },
    featurePriorities: features,
    retention: { horizonMonths: x.h, measure: recurring ? "still_paying" : "still_using", curve, reasonsToLeave: r.shuffle(LEAVE).slice(0, 3).map((reason, i) => ({ rank: i + 1, reason, frequency: r2(0.4 - i * 0.1) })) },
    challenge: { demandBefore, demandAfter: atProposed, changedMind: r2(demandBefore - atProposed) },
    buyingGroup: x.mk === "b2b" ? {
      accounts, signOff,
      roles: [
        { role: "user", stance: "yes", topConcern: "Learning something new in a busy week", quote: "If it saves me an hour a day, I'll push for it." },
        { role: "budget_holder", stance: "neutral", topConcern: "Payback in the first quarter", quote: "Show me the numbers from a business like ours." },
        { role: "decision_maker", stance: r.pick(["yes", "neutral"] as const), topConcern: "Risk to existing customers", quote: "I'd sign if we can leave after a trial." },
      ],
      blockers: [{ rank: 1, role: "budget_holder", blocker: "No clear payback yet", frequency: r2(signOff.reject) }],
      conditions: ["A trial period", "Help with setup"],
      signOffPrice: x.pts[Math.max(0, x.pts.indexOf(best.p) - 1)],
    } : null,
    productChanges: [
      { rank: 1, change: `Remove "${barriers[0].barrier.toLowerCase()}" with a done-for-you start`, why: "It was the most common reason to say no.", barrierAddressed: barriers[0].barrier },
      { rank: 2, change: "Show a payback figure on the pricing page", why: "Budget holders wanted the return spelled out.", barrierAddressed: barriers[1].barrier },
    ],
    validationScenarios: [
      { name: "Price test", method: "pricing_page", hypothesis: `${label(best.p)} sells at least as well as ${label(x.pp)} in revenue.`, successMetric: "Revenue per visitor over 2 weeks", effort: "low", checks: `Price point ${label(best.p)}` },
      { name: "Barrier interviews", method: "interview", hypothesis: `Real buyers name "${barriers[0].barrier.toLowerCase()}" as their main worry.`, successMetric: "6 of 10 interviews", effort: "medium", checks: barriers[0].barrier },
      { name: "Offer email", method: "cold_email", hypothesis: `${bestSegment} reply more than other segments.`, successMetric: "Reply rate on 200 sends", effort: "low", checks: bestSegment },
    ],
    predictions: {
      topObjection: ctx.topObjection, bestSegment, recommendedPrice: best.p, expectedDemand: atProposed,
      expectedSignOff: x.mk === "b2b" ? r2(signOff.approve + signOff.approveWithConditions) : null, expectedRetentionAtHorizon: curve.at(-1)!.share,
    },
  };
}
