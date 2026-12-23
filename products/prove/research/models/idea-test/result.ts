/**
 * The Idea test's own results section (ResearchResult.ideaTest). Holds no engine, LLM or cost fields, so the business view
 * keeps it whole. The arithmetic is checked too (shares add up, the recommended price is a tested one, retention never
 * rises), because an engine is outside our trust boundary and these numbers drive a pricing decision.
 */
import { z } from "zod";
import { PRICING_MODELS } from "./inputs";

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F​-‏‪-‮⁦-⁩]/g;
const Short = (max: number) => z.string().transform((s) => s.replace(CONTROL, "").trim()).pipe(z.string().min(1).max(max));
const Level = z.enum(["low", "medium", "high"]);
const Share = z.number().min(0).max(1);
const Price = z.number().positive().max(10_000_000);
const ranked = <T extends { rank: number }>(xs: T[]) => xs.every((x, i) => x.rank === i + 1);
const Ranked = <T extends z.ZodRawShape>(shape: T, max: number, min = 0) =>
  z.array(z.object({ rank: z.number().int().min(1), ...shape })).min(min).max(max).refine((xs) => ranked(xs as unknown as { rank: number }[]), "Must be ranked 1, 2, 3...");
const sumsToOne = (xs: number[]) => Math.abs(xs.reduce((a, b) => a + b, 0) - 1) <= 0.01;

/** The overall verdict on an idea. */
export const VIABILITY = ["strong", "promising", "needs_changes", "weak"] as const;
/** How each verdict is shown. */
export const VIABILITY_LABELS: Record<(typeof VIABILITY)[number], string> = {
  strong: "Strong", promising: "Promising", needs_changes: "Needs changes", weak: "Weak",
};
/** Roles in a B2B buying group. */
export const BUYING_ROLES = ["user", "budget_holder", "decision_maker"] as const;
const Stance = z.enum(["strong_yes", "yes", "neutral", "no", "strong_no"]);

const ModelPreference = z.object(Object.fromEntries(PRICING_MODELS.map((m) => [m, Share])) as Record<(typeof PRICING_MODELS)[number], typeof Share>).strict();

/** The Idea test's own section of a result. */
export const IdeaTestBlockSchema = z.object({
  market: z.enum(["b2b", "b2c"]),
  viability: z.object({
    rating: z.enum(VIABILITY),
    score: z.number().min(0).max(100),
    summary: Short(400),
    /** Share of personas who would buy at the proposed price, after the sceptic's challenge. */
    demandShare: Share,
    /** Where the proposed price sits against the range buyers accept. */
    priceFit: z.enum(["inside", "below", "above"]),
  }),
  pricing: z.object({
    currency: z.string().regex(/^[A-Z]{3}$/),
    model: z.enum(PRICING_MODELS),
    points: z.array(z.object({
      price: Price,
      purchaseRate: Share,
      /** Price × purchase rate, with the proposed price = 100. */
      revenueIndex: z.number().min(0).max(100_000),
      n: z.number().int().min(0),
    })).min(3).max(7),
    /** From the four price questions; null when the panel's answers didn't give a usable range. */
    acceptableRange: z.object({ low: Price, high: Price }).refine((r) => r.low <= r.high, "The acceptable range is the wrong way round").nullable(),
    optimalPrice: Price.nullable(),
    recommendedPrice: Price,
    recommendedModel: z.enum(PRICING_MODELS),
    modelPreference: ModelPreference,
    elasticityNote: Short(300),
  }),
  bestCustomers: z.array(z.object({ segment: Short(120), why: Short(400), demandShare: Share, recommendedPrice: Price })).min(1).max(5),
  adoptionBarriers: Ranked({ barrier: Short(200), frequency: Share, severity: Level, whoRaisesIt: Short(120) }, 8),
  switching: z.object({
    mainAlternative: Short(80),
    averageEffort: z.number().min(0).max(10),
    lockIns: z.array(Short(200)).max(5),
    triggers: z.array(Short(200)).max(5),
  }),
  featurePriorities: Ranked({ feature: Short(120), mustHaveShare: Share, source: z.enum(["given", "named_by_buyers"]) }, 10),
  retention: z.object({
    horizonMonths: z.union([z.literal(3), z.literal(6), z.literal(12)]),
    measure: z.enum(["still_paying", "still_using"]),
    curve: z.array(z.object({ month: z.number().int().min(1).max(12), share: Share })).min(1).max(12),
    reasonsToLeave: Ranked({ reason: Short(200), frequency: Share }, 6),
  }),
  /** Before and after the sceptic's challenge (the recommendation uses the after figures). */
  challenge: z.object({ demandBefore: Share, demandAfter: Share, changedMind: Share,
    /** The largest share of the talk one person took in their group; above half, one voice led the room. Null on older runs. */
    dominantVoiceShare: Share.nullable().default(null) }),
  /** B2B only; null for B2C. */
  buyingGroup: z.object({
    accounts: z.number().int().min(1),
    signOff: z.object({ approve: Share, approveWithConditions: Share, reject: Share }),
    roles: z.array(z.object({ role: z.enum(BUYING_ROLES), stance: Stance, topConcern: Short(200), quote: Short(400) })).length(3)
      .refine((rs) => new Set(rs.map((r) => r.role)).size === 3, "Each buying role once"),
    blockers: Ranked({ role: z.enum(BUYING_ROLES), blocker: Short(200), frequency: Share }, 5),
    conditions: z.array(Short(200)).max(5),
    signOffPrice: Price.nullable(),
  }).nullable(),
  productChanges: Ranked({ change: Short(300), why: Short(600), barrierAddressed: Short(200) }, 6, 1),
  validationScenarios: z.array(z.object({
    name: Short(120),
    method: z.enum(["landing_page", "cold_email", "ad", "call_script", "pricing_page", "survey", "interview", "other"]),
    hypothesis: Short(400),
    successMetric: Short(200),
    effort: Level,
    /** The barrier or price point it checks. */
    checks: Short(200),
  })).min(2).max(5),
  /** Plain values the learning loop compares with real outcomes later. */
  predictions: z.object({
    topObjection: Short(200),
    bestSegment: Short(120),
    recommendedPrice: Price,
    expectedDemand: Share,
    expectedSignOff: Share.nullable(),
    expectedRetentionAtHorizon: Share,
  }),
}).superRefine((b, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
  const prices = b.pricing.points.map((p) => p.price);
  if (new Set(prices).size !== prices.length || prices.some((p, i) => i > 0 && p <= prices[i - 1])) issue(["pricing", "points"], "Price points must be different and in order");
  if (!prices.includes(b.pricing.recommendedPrice)) issue(["pricing", "recommendedPrice"], "The recommended price must be one of the tested prices");
  if (b.predictions.recommendedPrice !== b.pricing.recommendedPrice) issue(["predictions", "recommendedPrice"], "The prediction must match the recommended price");
  if (!sumsToOne(Object.values(b.pricing.modelPreference))) issue(["pricing", "modelPreference"], "Pricing model shares must add up to 1");
  const c = b.retention.curve;
  if (c.some((p, i) => i > 0 && (p.month <= c[i - 1].month || p.share > c[i - 1].share))) issue(["retention", "curve"], "Retention must go forward in time and never rise");
  if (c.at(-1)!.month !== b.retention.horizonMonths) issue(["retention", "curve"], "Retention must end at the horizon");
  if (b.predictions.expectedRetentionAtHorizon !== c.at(-1)!.share) issue(["predictions", "expectedRetentionAtHorizon"], "The prediction must match the retention curve");
  if ((b.market === "b2b") !== (b.buyingGroup !== null)) issue(["buyingGroup"], b.market === "b2b" ? "A B2B idea test needs its buying group" : "A B2C idea test has no buying group");
  if (b.buyingGroup) {
    const s = b.buyingGroup.signOff;
    if (!sumsToOne([s.approve, s.approveWithConditions, s.reject])) issue(["buyingGroup", "signOff"], "Sign-off shares must add up to 1");
    if (b.predictions.expectedSignOff === null) issue(["predictions", "expectedSignOff"], "A B2B idea test predicts its sign-off rate");
  } else if (b.predictions.expectedSignOff !== null) issue(["predictions", "expectedSignOff"], "A B2C idea test has no sign-off rate");
});

/** A validated Idea test section. */
export type IdeaTestBlock = z.output<typeof IdeaTestBlockSchema>;
/** An Idea test section before validation. */
export type IdeaTestBlockInput = z.input<typeof IdeaTestBlockSchema>;
