/**
 * Turns the Concordia idea_test scenario's answer (its own snake_case JSON) into the standard ResearchResult with an
 * Idea test section. The answer is untrusted: it is parsed with bounded schemas here, the result is checked again with
 * ResearchResultSchema by the research module, and the written parts must not bring in links, email addresses or phone
 * numbers that the business didn't write itself (a sign that text in the inputs steered the simulation).
 */
import { z } from "zod";
import { PRICING_MODELS, priceLabel, type IdeaTestInputs } from "./inputs";
import type { ResearchResultInput } from "../../types";

const S = (max: number) => z.string().min(1).max(max);
const Share = z.number().min(0).max(1);
const Level = z.enum(["low", "medium", "high"]);
const Stance = z.enum(["strong_yes", "yes", "neutral", "no", "strong_no"]);
const Role = z.enum(["user", "budget_holder", "decision_maker"]);
const Theme = z.object({ label: S(120), detail: S(600), frequency: Share, severity: Level });

const AnswerSchema = z.object({
  version: z.literal(1),
  scenario: z.literal("idea_test"),
  market: z.enum(["b2b", "b2c"]),
  persona_count: z.number().int().min(1).max(10_000),
  partial: z.boolean().default(false),
  meta: z.object({ llm_model: S(80), upstream_commit: S(64) }),
  personas: z.array(z.object({
    id: S(60), segment: S(120), role: Role.nullable().default(null), summary: S(400), first_reaction: S(600),
    final_stance: Stance, final_position: S(600), quote: S(400), objections: z.array(S(200)).max(8),
  })).min(1).max(60),
  aggregates: z.object({
    demand: z.object({ share_before: Share, share_after: Share, changed_mind: Share, by_segment: z.array(z.object({ segment: S(120), share: Share, n: z.number().int().min(0) })).min(1).max(12),
      // Largest share of the talk one person took in their group (engines from 2026-12-21; older answers lack it).
      dominant_voice_share: Share.nullable().default(null) }),
    pricing: z.object({
      points: z.array(z.object({ price: z.number().positive(), purchase_rate: Share, revenue_index: z.number().min(0), n: z.number().int().min(0) })).min(3).max(7),
      acceptable_range: z.object({ low: z.number().positive(), high: z.number().positive() }).nullable(),
      optimal_price: z.number().positive().nullable(),
      recommended_price: z.number().positive(),
      price_fit: z.enum(["inside", "below", "above"]),
      model_preference: z.record(z.enum(PRICING_MODELS), Share),
      recommended_model: z.enum(PRICING_MODELS),
    }),
    switching: z.object({ main_alternative: S(80), average_effort: z.number().min(0).max(10), lock_ins: z.array(S(200)).max(5), triggers: z.array(S(200)).max(5) }),
    features: z.array(z.object({ feature: S(120), must_have_share: Share, source: z.enum(["given", "named_by_buyers"]) })).max(10),
    retention: z.object({
      measure: z.enum(["still_paying", "still_using"]),
      curve: z.array(z.object({ month: z.number().int().min(1).max(12), share: Share })).min(1).max(12),
      reasons_to_leave: z.array(z.object({ reason: S(200), frequency: Share })).max(6),
    }),
    barriers: z.array(z.object({ barrier: S(200), frequency: Share, severity: Level, who: S(120) })).max(8),
    objections: z.array(Theme).max(15),
    themes: z.array(Theme).max(15),
    buying_group: z.object({
      accounts: z.number().int().min(1),
      sign_off: z.object({ approve: Share, approve_with_conditions: Share, reject: Share }),
      roles: z.array(z.object({ role: Role, stance: Stance, top_concern: S(200), quote: S(400) })).length(3),
      blockers: z.array(z.object({ role: Role, blocker: S(200), frequency: Share })).max(5),
      conditions: z.array(S(200)).max(5),
      sign_off_price: z.number().positive().nullable(),
    }).nullable(),
    viability: z.object({ rating: z.enum(["strong", "promising", "needs_changes", "weak"]), score: z.number().min(0).max(100) }),
  }),
  written: z.object({
    verdict: S(300), viability_summary: S(400), elasticity_note: S(300),
    best_customers: z.array(z.object({ segment: S(120), why: S(400) })).min(1).max(5),
    product_changes: z.array(z.object({ change: S(300), why: S(600), barrier_addressed: S(200) })).min(1).max(6),
    recommendations: z.array(z.object({ change: S(300), why: S(600), expected_impact: Level })).min(1).max(10),
    validation_scenarios: z.array(z.object({
      name: S(120), method: z.enum(["landing_page", "cold_email", "ad", "call_script", "pricing_page", "survey", "interview", "other"]),
      hypothesis: S(400), success_metric: S(200), effort: Level, checks: S(200),
    })).min(2).max(5),
    confidence_reasons: z.array(S(300)).max(3),
  }),
  buyer_profile: z.object({
    industries: z.array(S(80)).max(10),
    company_size: z.object({ min_employees: z.number().int().min(1), max_employees: z.number().int().min(1).nullable(), label: S(40) }),
    locations: z.array(S(80)).max(10),
    job_titles: z.array(S(80)).min(1).max(15),
    signals: z.array(z.object({ kind: z.enum(["hiring", "expanding", "website", "tech", "funding", "other"]), detail: S(200) })).max(10),
  }),
});
/** The Idea test engine's parsed answer. */
export type IdeaTestAnswer = z.output<typeof AnswerSchema>;

/** The engine's answer failed validation; nothing is stored. */
export class AnswerRejected extends Error {}

const SEV = { high: 3, medium: 2, low: 1 } as const;
const byWeight = <T extends { frequency: number; severity: keyof typeof SEV }>(xs: T[]) =>
  [...xs].sort((a, b) => SEV[b.severity] - SEV[a.severity] || b.frequency - a.frequency).map((x, i) => ({ rank: i + 1, ...x }));
const byFrequency = <T extends { frequency: number }>(xs: T[]) => [...xs].sort((a, b) => b.frequency - a.frequency).map((x, i) => ({ rank: i + 1, ...x }));

// Contact details and links: the written parts may only repeat ones the business itself wrote.
const CONTACTS = /\bhttps?:\/\/[^\s<>"')]+|\bwww\.[^\s<>"')]+|[\w.+-]+@[\w-]+\.[\w.-]+|\+?\d[\d\s().-]{7,}\d/gi;
const norm = (s: string) => s.toLowerCase().replace(/[\s().-]/g, "").replace(/[.,;:!?]+$/, "");
/** Links, emails and phone numbers in a text, normalised. Kept with the engine reference so results can be checked later. */
export function contactsIn(texts: string[]): string[] {
  // Capped (20 of up to 200 characters) so the engine reference that carries them stays small.
  return [...new Set(texts.flatMap((t) => (t.match(CONTACTS) ?? []).map((c) => norm(c).slice(0, 200))))].slice(0, 20);
}
/** The fence the scenario wraps business text in. It must never come back out in the written parts. */
const FENCE = /⟦|⟧|BUSINESS_TEXT/;

/** What the mapper needs from the experiment to build the result. */
export type MapContext = {
  inputs: Pick<IdeaTestInputs, "market" | "pricing" | "horizonMonths" | "personaCount" | "rounds">;
  /** Contacts the business wrote (contactsIn), the only ones allowed back out. */
  allowedContacts: string[];
  usage: { prompt: number; completion: number };
  durationMs: number;
  engineKey: string;
  costCents: number;
};

/** Turns the engine's answer into a ResearchResult, or throws AnswerRejected. */
export function mapIdeaTestAnswer(raw: unknown, ctx: MapContext): ResearchResultInput {
  const parsed = AnswerSchema.safeParse(raw);
  if (!parsed.success) throw new AnswerRejected(`Answer shape: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const a = parsed.data;
  const g = a.aggregates, w = a.written, i = ctx.inputs;
  if (a.market !== i.market) throw new AnswerRejected("Answer is for the other market");

  // Written parts: no fence markers, and no links or contact details the business didn't write itself.
  const writtenText = JSON.stringify([w, a.personas.map((p) => [p.summary, p.first_reaction, p.final_position, p.quote])]);
  if (FENCE.test(writtenText)) throw new AnswerRejected("Answer contains fence markers");
  const allowed = new Set(ctx.allowedContacts);
  const strangers = contactsIn([writtenText]).filter((c) => !allowed.has(c));
  if (strangers.length) throw new AnswerRejected("Answer contains links or contact details that weren't in the inputs");

  // Tested prices must be the ones we sent.
  const sent = i.pricing.pricePoints;
  const got = g.pricing.points.map((p) => p.price);
  if (got.length !== sent.length || got.some((p, k) => p !== sent[k])) throw new AnswerRejected("Answer tested other prices");

  const label = (p: number) => priceLabel(p, i.pricing.currency, i.pricing.model, i.pricing.unit);
  const segs = [...g.demand.by_segment].sort((x, y) => y.share - x.share);
  const curve = g.retention.curve;
  const signOff = g.buying_group?.sign_off;
  const objections = byWeight(g.objections);
  const reasons = [
    "Simulated buyers, not market data: check it with the real-world tests below.",
    `${a.persona_count} simulated buyers${i.market === "b2b" ? ` in ${a.persona_count / 3} buying groups` : ""}.`,
    ...(a.partial ? ["The run reached its budget before finishing, so some steps were cut short."] : []),
    ...w.confidence_reasons,
  ].slice(0, 5);
  const level = a.partial || a.persona_count < 24 ? "low" : "medium";
  const modelPreference = Object.fromEntries(PRICING_MODELS.map((m) => [m, g.pricing.model_preference[m] ?? 0])) as Record<(typeof PRICING_MODELS)[number], number>;
  const best = (n: number) => segs.slice(0, n).map((s) => ({ segment: s.segment, score: Math.round(s.share * 100), why: w.best_customers.find((b) => b.segment === s.segment)?.why ?? "Most likely to buy at the tested prices." }));
  const worst = [...segs].reverse().slice(0, Math.min(2, Math.max(1, segs.length - 1))).map((s) => ({ segment: s.segment, score: Math.round(s.share * 100), why: "Least likely to buy at the tested prices." }));

  return {
    verdict: w.verdict,
    confidence: { level, reasons },
    scores: g.pricing.points.map((p) => ({ kind: "option" as const, label: label(p.price), score: Math.round(p.purchase_rate * 100), n: p.n })),
    personaReactions: a.personas.slice(0, 50).map((p) => ({
      personaId: p.id, summary: p.summary, firstReaction: p.first_reaction, finalStance: p.final_stance, finalPosition: p.final_position, quote: p.quote, objections: p.objections,
    })),
    themes: byWeight(g.themes).map(({ rank, label: l, detail, frequency, severity }) => ({ rank, label: l, detail, frequency, severity })),
    objections: objections.map(({ rank, label: l, detail, frequency, severity }) => ({ rank, label: l, detail, frequency, severity })),
    segments: { best: best(Math.min(2, segs.length)), worst },
    recommendations: w.recommendations.map((r, k) => ({ rank: k + 1, change: r.change, why: r.why, expectedImpact: r.expected_impact })),
    suggestedTests: w.validation_scenarios.map((v) => ({ name: v.name, method: v.method, hypothesis: v.hypothesis, successMetric: v.success_metric, effort: v.effort })),
    buyerProfile: {
      industries: a.buyer_profile.industries,
      companySize: { minEmployees: a.buyer_profile.company_size.min_employees, maxEmployees: a.buyer_profile.company_size.max_employees, label: a.buyer_profile.company_size.label },
      locations: a.buyer_profile.locations, jobTitles: a.buyer_profile.job_titles, signals: a.buyer_profile.signals,
    },
    // Replaced by the research module with the evidence it gathered (traceClaims); nothing here is cited, so every item is
    // labelled simulated opinion unless the module finds a citation it gathered.
    evidence: [{ id: "E0", title: "Simulated focus group (opinions, not facts)", url: null, kind: "simulation" as const }],
    // Comparable with other models' answers (cross-model validation): buying at each tested price, and demand at the proposed price.
    findings: [
      ...g.pricing.points.map((p) => ({ dimension: "price_acceptance" as const, subject: label(p.price), value: Math.round(p.purchase_rate * 100) })),
      // Demand judged alone, before the group talked: discussion is where groupthink moves answers most, so the headline
      // and the figures compared across models use the independent read (docs/industry/research/RULES.md).
      { dimension: "purchase_intent" as const, subject: label(i.pricing.proposedPrice), value: Math.round(g.demand.share_before * 100) },
    ],
    runMetadata: {
      modelType: "idea_test" as const, engine: ctx.engineKey, engineCommit: a.meta.upstream_commit, llmModel: a.meta.llm_model,
      personaCount: a.persona_count, rounds: i.rounds,
      tokens: { prompt: ctx.usage.prompt, completion: ctx.usage.completion, total: ctx.usage.prompt + ctx.usage.completion },
      cost: { amountCents: ctx.costCents, currency: "USD" }, durationMs: ctx.durationMs,
    },
    ideaTest: {
      market: a.market,
      viability: { rating: g.viability.rating, score: g.viability.score, summary: w.viability_summary, demandShare: g.demand.share_before, priceFit: g.pricing.price_fit },
      pricing: {
        currency: i.pricing.currency, model: i.pricing.model,
        points: g.pricing.points.map((p) => ({ price: p.price, purchaseRate: p.purchase_rate, revenueIndex: p.revenue_index, n: p.n })),
        acceptableRange: g.pricing.acceptable_range, optimalPrice: g.pricing.optimal_price,
        recommendedPrice: g.pricing.recommended_price, recommendedModel: g.pricing.recommended_model, modelPreference, elasticityNote: w.elasticity_note,
      },
      bestCustomers: segs.slice(0, 5).map((s) => ({
        segment: s.segment, why: w.best_customers.find((b) => b.segment === s.segment)?.why ?? "Most likely to buy at the tested prices.",
        demandShare: s.share, recommendedPrice: g.pricing.recommended_price,
      })),
      adoptionBarriers: byWeight(g.barriers).map(({ rank, barrier, frequency, severity, who }) => ({ rank, barrier, frequency, severity, whoRaisesIt: who })),
      switching: { mainAlternative: g.switching.main_alternative, averageEffort: g.switching.average_effort, lockIns: g.switching.lock_ins, triggers: g.switching.triggers },
      featurePriorities: [...g.features].sort((x, y) => y.must_have_share - x.must_have_share).map((f, k) => ({ rank: k + 1, feature: f.feature, mustHaveShare: f.must_have_share, source: f.source })),
      retention: { horizonMonths: i.horizonMonths, measure: g.retention.measure, curve, reasonsToLeave: byFrequency(g.retention.reasons_to_leave) },
      challenge: { demandBefore: g.demand.share_before, demandAfter: g.demand.share_after, changedMind: g.demand.changed_mind, dominantVoiceShare: g.demand.dominant_voice_share },
      buyingGroup: g.buying_group ? {
        accounts: g.buying_group.accounts,
        signOff: { approve: g.buying_group.sign_off.approve, approveWithConditions: g.buying_group.sign_off.approve_with_conditions, reject: g.buying_group.sign_off.reject },
        roles: g.buying_group.roles.map((r) => ({ role: r.role, stance: r.stance, topConcern: r.top_concern, quote: r.quote })),
        blockers: byFrequency(g.buying_group.blockers),
        conditions: g.buying_group.conditions, signOffPrice: g.buying_group.sign_off_price,
      } : null,
      productChanges: w.product_changes.map((c, k) => ({ rank: k + 1, change: c.change, why: c.why, barrierAddressed: c.barrier_addressed })),
      validationScenarios: w.validation_scenarios.map((v) => ({ name: v.name, method: v.method, hypothesis: v.hypothesis, successMetric: v.success_metric, effort: v.effort, checks: v.checks })),
      predictions: {
        topObjection: objections[0]?.label ?? byWeight(g.barriers)[0]?.barrier ?? "None raised",
        bestSegment: segs[0].segment, recommendedPrice: g.pricing.recommended_price, expectedDemand: g.demand.share_before,
        expectedSignOff: signOff ? Math.round((signOff.approve + signOff.approve_with_conditions) * 100) / 100 : null,
        expectedRetentionAtHorizon: curve.at(-1)!.share,
      },
    },
  };
}
