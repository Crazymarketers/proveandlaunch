import "server-only";
import { registerEvidenceSource, type EvidenceDraft, type EvidenceSource } from "./evidence";
import { affordability, loadFigures, priceInUsd } from "./figures";
import { worldBankUrl } from "./checks";
import { marketGroups } from "./personas";
import { defaultEstimate, registerModelProfile, SAFETY_MARGIN, TOKENS, type PlanShape, type WorkEstimate } from "./profiles";
import type { ExperimentInputs, MarketContext, MarketInputs, ReactionInputs } from "./types";

/**
 * How the Reaction and Market models plug into the shared research layer: their cost estimates and focus group limits,
 * the Market model's public figures as evidence, and the figures each Market run takes with it.
 */

/** Characters per token, roughly, for English text. */
const CHARS_PER_TOKEN = 4;
/** The engine summarises the seed documents once; each person then reads the summary, not the documents. */
const SEED_SUMMARY_TOKENS = 1500;

/**
 * Reaction: everyone reacts alone, then speaks once per round of spread, the critic challenges, a few are interviewed.
 * On top of that, the seed documents are read once and summarised, and each person reads the summary.
 */
export function estimateReaction(inputs: ExperimentInputs, p: PlanShape): WorkEstimate {
  const x = inputs as ReactionInputs;
  const base = defaultEstimate(inputs, { ...p, options: 1 });
  const seed = Math.ceil(x.seedDocuments.reduce((n, d) => n + d.text.length, 0) / CHARS_PER_TOKEN);
  const extra = seed ? seed * 2 + p.personas * Math.min(seed, SEED_SUMMARY_TOKENS) : 0;
  return { llmCalls: base.llmCalls + (seed ? 1 : 0), tokens: base.tokens + Math.ceil((extra * SAFETY_MARGIN) / 1000) * 1000 };
}

/** Market: the protocol over the whole panel, plus one synthesis per market (ranking, entry plan, risks). */
export function estimateMarket(inputs: ExperimentInputs, p: PlanShape): WorkEstimate {
  const x = inputs as MarketInputs;
  const base = defaultEstimate(inputs, { ...p, options: 1 });
  const perMarket = x.markets.length * (TOKENS.synthesis + p.evidence * TOKENS.evidence);
  return { llmCalls: base.llmCalls + x.markets.length, tokens: base.tokens + Math.ceil((perMarket * SAFETY_MARGIN) / 1000) * 1000 };
}

registerModelProfile("reaction", { estimate: estimateReaction, panel: { min: 20, max: 200 }, maxRounds: 10 });
// Up to 100 people per market and 10 markets; the business's plan usually caps it lower. One round per year of the horizon.
registerModelProfile("market", { estimate: estimateMarket, panel: { min: 20, max: 1000 }, maxRounds: 3 });

/** One evidence item per market country with figures: the World Bank's World Development Indicators (CC BY 4.0). */
export async function gatherPublicFigures(inputs: MarketInputs): Promise<EvidenceDraft[]> {
  const figures = await loadFigures(inputs.markets.map((m) => m.countryCode));
  return figures.filter((c) => c.evidence && c.figures.length).map((c) => ({
    source: "public_figures",
    kind: "dataset" as const,
    title: c.evidence!.title,
    url: worldBankUrl(c.countryCode),
    snippet: c.figures.map((f) => `${f.label}: ${f.value.toLocaleString("en-US", { maximumFractionDigits: 2 })} ${f.unit} (${f.year})`).join("; ").slice(0, 600),
    publishedAt: null,
  }));
}

/** Evidence source for public country figures, used by the Market model. */
export const PUBLIC_FIGURES_SOURCE: EvidenceSource = {
  key: "public_figures",
  gather: async (c) => (c.modelType === "market" ? gatherPublicFigures(c.inputs as MarketInputs) : []),
};
registerEvidenceSource(PUBLIC_FIGURES_SOURCE);

/**
 * The figures a Market run takes with it, per market, with the evidence ref the engine must cite for each country.
 * Fetched in the background job, never while a person waits.
 */
export async function marketContext(inputs: MarketInputs, gathered: { ref: string; url: string | null }[]): Promise<MarketContext> {
  const figures = await loadFigures(inputs.markets.map((m) => m.countryCode));
  const yearlyUsd = await priceInUsd(inputs.product.price);
  return {
    yearlyUsd,
    markets: marketGroups(inputs).map(({ name, market }) => {
      const c = figures.find((x) => x.countryCode === market.countryCode)!;
      const ref = c.figures.length ? gathered.find((g) => g.url === worldBankUrl(market.countryCode))?.ref ?? null : null;
      return { name, countryCode: market.countryCode, evidenceId: ref, affordability: affordability(yearlyUsd, c), figures: c.figures };
    }),
  };
}
