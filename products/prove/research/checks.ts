/**
 * An engine's result must answer the question the business asked. These checks run after the schema check, against
 * the experiment's own inputs: an engine can't swap the markets, the stakeholder groups, the horizon or the kind of
 * announcement, and can't invent buyers where the design says there are none. Any mismatch fails the run.
 */
import type { CountryFigures } from "./figures";
import type { Audience, BASES, ExperimentInputs, MarketInputs, ModelType, ReactionInputs, ResearchResult } from "./types";

/**
 * Problems with an engine's result measured against the experiment's own inputs; an empty list means it may be
 * shown.
 */
export function checkAgainstInputs(m: ModelType, inputs: ExperimentInputs, audience: Audience, r: ResearchResult): string[] {
  const issues: string[] = [];
  const same = (a: string[], b: string[]) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);
  if (m === "market" && r.market) {
    const x = inputs as MarketInputs;
    const key = (k: { name: string; countryCode: string; kind: string }) => `${k.name.trim().toLowerCase()}|${k.countryCode}|${k.kind}`;
    if (!same(r.market.markets.map(key), x.markets.map(key))) issues.push("market: the markets aren't the ones asked about");
    if (r.market.horizonMonths !== x.horizonMonths) issues.push("market: the horizon isn't the one asked for");
    if ((x.product.sells === "b2c" || audience.jobTitles.length === 0) && r.buyerProfile !== null) issues.push("buyerProfile: there are no buyers to profile for this market run");
  }
  if (m === "reaction" && r.reaction) {
    const x = inputs as ReactionInputs;
    const labels = x.stakeholders.map((g) => g.label.toLowerCase());
    if (!same(r.reaction.groups.map((g) => g.label.toLowerCase()), labels)) issues.push("reaction: the groups aren't the stakeholders asked about");
    if (r.reaction.timeline.some((p) => p.groups.some((g) => !labels.includes(g.group.toLowerCase())))) issues.push("reaction: the timeline names a group that wasn't asked about");
    if (r.reaction.announcementType !== x.announcementType) issues.push("reaction: a different kind of announcement");
  }
  return issues;
}

/** The price shown is always the one the business entered, with our own dollar conversion (null when we can't convert). */
export function withEnteredPrice(r: ResearchResult, inputs: MarketInputs, yearlyUsd: number | null): ResearchResult {
  if (!r.market) return r;
  return { ...r, market: { ...r.market, price: { ...inputs.product.price, yearlyUsd: yearlyUsd === null ? null : Math.round(yearlyUsd * 100) / 100 } } };
}

/** The World Bank page for a country: how a market's public-figures evidence item is recognised among the gathered ones. */
export const worldBankUrl = (countryCode: string) => `https://data.worldbank.org/country/${countryCode.toUpperCase()}`;

type Gathered = { ref: string; url: string | null };
type MarketBlock = NonNullable<ResearchResult["market"]>;
type FindingRow = ResearchResult["findings"][number];

/**
 * Market citations, after traceClaims. An engine can't invent a statistic:
 * - a reason based on a figure stands only when it cites that market's own World Bank item; anything else becomes AI judgement;
 * - other reasons keep a citation only when it names gathered evidence;
 * - a dimension or risk based on a figure needs that market to have figures;
 * - the figures shown are always ours, from the cache, never the engine's.
 * It also adds the comparable findings (segment fit per priority segment, price acceptance) for cross-model validation.
 */
export function traceMarket(r: ResearchResult, gathered: Gathered[], figures: CountryFigures[]): ResearchResult {
  if (!r.market) return r;
  const known = new Set(gathered.map((g) => g.ref));
  const refFor = (cc: string) => gathered.find((g) => g.url === worldBankUrl(cc))?.ref ?? null;
  const markets: MarketBlock["markets"] = r.market.markets.map((m) => {
    const c = figures.find((x) => x.countryCode === m.countryCode && x.figures.length);
    const ref = c ? refFor(m.countryCode) : null;
    const backed = !!(c && ref);
    const basis = <T extends { basis: (typeof BASES)[number] }>(x: T): T => (x.basis === "figure" && !backed ? { ...x, basis: "ai_judgement" } : x);
    return {
      ...m,
      reasons: m.reasons.map((x) => {
        const { evidenceId, ...rest } = x;
        if (x.basis === "figure") return backed && evidenceId === ref ? x : { ...rest, basis: "ai_judgement" as const };
        return evidenceId && known.has(evidenceId) ? x : rest;
      }),
      dimensions: Object.fromEntries(Object.entries(m.dimensions).map(([k, d]) => [k, basis(d)])) as MarketBlock["markets"][number]["dimensions"],
      economicRisks: m.economicRisks.map(basis),
      figures: backed ? c!.figures.map((f) => ({ ...f, evidenceId: ref!, countryLevel: m.kind !== "country" })) : [],
    };
  });

  // Comparable findings: how each priority segment fits (its best market's score) and how the price is received.
  const found: FindingRow[] = [];
  const seen = new Set(r.findings.map((f) => `${f.dimension}|${f.subject.toLowerCase()}`));
  const put = (f: FindingRow) => { const k = `${f.dimension}|${f.subject.toLowerCase()}`; if (!seen.has(k)) { seen.add(k); found.push(f); } };
  for (const m of markets) for (const s of m.prioritySegments) put({ dimension: "segment_fit", subject: s.segment, value: m.score, evidenceIds: [] });
  const p = r.market.price;
  const afford = markets.map((m) => m.dimensions.affordability.score);
  if (afford.length) put({ dimension: "price_acceptance", subject: `${p.currency} ${p.amount} ${p.period.replace("_", " ")}`, value: Math.round(afford.reduce((a, b) => a + b, 0) / afford.length), evidenceIds: [] });

  return { ...r, findings: [...r.findings, ...found].slice(0, 30), market: { ...r.market, markets } };
}
