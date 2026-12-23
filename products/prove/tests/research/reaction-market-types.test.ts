import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { ENGINE_FACTORIES } from "@/products/prove/research/engine";
import {
  CreateExperimentSchema, MarketInputsSchema, MODEL_TYPES, MODEL_LABELS, ReactionInputsSchema, validateResult, AudienceSchema, InputsSchema,
} from "@/products/prove/research/types";
import { traceClaims } from "@/products/prove/research/protocol";
import { traceMarket, worldBankUrl } from "@/products/prove/research/checks";
import type { CountryFigures } from "@/products/prove/research/figures";
import { testPlan } from "../../../../tests/helpers/research-plan";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;

const BRIEF = "From 1 March our monthly bookkeeping plan goes from $149 to $179 for all existing and new clients.";
const audience = { description: "Owners of small service businesses that use a bookkeeper", jobTitles: ["Owner"] };

const reactionInputs = (over: J = {}) => ({
  announcementType: "price_rise",
  stakeholders: [
    { kind: "customers", label: "Existing clients", weight: "high" },
    { kind: "employees", label: "Bookkeepers", weight: "medium" },
    { kind: "competitors", label: "Local firms", weight: "low" },
  ],
  ...over,
});
const marketInputs = (over: J = {}) => ({
  product: { name: "Acme Books", category: "Bookkeeping software", sells: "b2b", price: { amount: 49, currency: "USD", period: "monthly" } },
  markets: [
    { name: "Kenya", kind: "country", countryCode: "KE" },
    { name: "Lagos", kind: "city", countryCode: "NG" },
    { name: "Ghana", kind: "country", countryCode: "GH" },
  ],
  ...over,
});

describe("research models", () => {
  it("are the four business-facing models, with Reaction and Market replacing the generic two", () => {
    expect(MODEL_TYPES).toContain("reaction");
    expect(MODEL_TYPES).toContain("market");
    expect(MODEL_TYPES).not.toContain("social_reaction");
    expect(MODEL_TYPES).not.toContain("market_simulation");
    expect(MODEL_LABELS.reaction.name).toBe("Reaction");
    expect(MODEL_LABELS.market.name).toBe("Market");
  });
});

describe("Reaction inputs", () => {
  it("fills the defaults", () => {
    const p = ReactionInputsSchema.parse(reactionInputs());
    expect(p.rounds).toBe(5);
    expect(p.personaCount).toBe(60);
    expect(p.channels).toEqual(["social"]);
    expect(p.seedDocuments).toEqual([]);
    expect(p.competitors).toEqual([]);
  });

  it.each([
    ["no stakeholders", { stakeholders: [] }],
    ["seven stakeholder groups", { stakeholders: Array.from({ length: 7 }, (_, i) => ({ kind: "other", label: `G${i}`, weight: "low" })) }],
    ["two groups with the same label", { stakeholders: [{ kind: "customers", label: "Clients", weight: "low" }, { kind: "media", label: "clients", weight: "low" }] }],
    ["an unknown announcement type", { announcementType: "rumour" }],
    ["two rounds", { rounds: 2 }],
    ["eleven rounds", { rounds: 11 }],
    ["ten people", { personaCount: 10 }],
    ["six seed documents", { seedDocuments: Array.from({ length: 6 }, (_, i) => ({ title: `D${i}`, text: "x" })) }],
    ["five channels", { channels: ["press", "social", "email", "website", "internal"] }],
  ])("refuses %s", (_l, over) => {
    expect(ReactionInputsSchema.safeParse(reactionInputs(over)).success).toBe(false);
  });

  it("allows seed documents up to 60,000 characters in total and refuses one more, naming the field", () => {
    const docs = (extra: number) => [
      { title: "A", text: "a".repeat(20_000) }, { title: "B", text: "b".repeat(20_000) }, { title: "C", text: "c".repeat(20_000 - 1 + extra) },
    ];
    expect(ReactionInputsSchema.safeParse(reactionInputs({ seedDocuments: docs(1) })).success).toBe(true);
    // 20,000 is the per-document cap, so go over the total with a fourth document instead.
    const over = ReactionInputsSchema.safeParse(reactionInputs({ seedDocuments: [...docs(1), { title: "D", text: "d" }] }));
    expect(over.success).toBe(false);
    expect(over.error!.issues[0].path).toEqual(["seedDocuments"]);
  });

  it("cleans control characters from seed documents", () => {
    const p = ReactionInputsSchema.parse(reactionInputs({ seedDocuments: [{ title: "Note\u0007", text: "Hello‮ there" }] }));
    expect(p.seedDocuments[0]).toEqual({ title: "Note", text: "Hello there" });
  });
});

describe("Market inputs", () => {
  it("fills the defaults", () => {
    const p = MarketInputsSchema.parse(marketInputs());
    expect(p.horizonMonths).toBe(24);
    expect(p.personaCount).toBe(40);
  });

  it.each([
    ["one market", { markets: [{ name: "Kenya", kind: "country", countryCode: "KE" }] }],
    ["eleven markets", { markets: Array.from({ length: 11 }, (_, i) => ({ name: `City ${i}`, kind: "city", countryCode: "KE" })) }],
    ["the same market twice", { markets: [{ name: "Kenya", kind: "country", countryCode: "KE" }, { name: "kenya", kind: "country", countryCode: "ke" }] }],
    ["a three-letter country code", { markets: [{ name: "Kenya", kind: "country", countryCode: "KEN" }, { name: "Ghana", kind: "country", countryCode: "GH" }] }],
    ["a zero price", { product: { ...marketInputs().product, price: { amount: 0, currency: "USD", period: "monthly" } } }],
    ["a made-up currency code", { product: { ...marketInputs().product, price: { amount: 5, currency: "usd", period: "monthly" } } }],
    ["an 18-month horizon", { horizonMonths: 18 }],
    ["150 agents per market", { personaCount: 150 }],
  ])("refuses %s", (_l, over) => {
    expect(MarketInputsSchema.safeParse(marketInputs(over)).success).toBe(false);
  });

  it("upper-cases country codes", () => {
    const p = MarketInputsSchema.parse(marketInputs({ markets: [{ name: "Kenya", kind: "country", countryCode: "ke" }, { name: "Ghana", kind: "country", countryCode: "gh" }] }));
    expect(p.markets.map((m) => m.countryCode)).toEqual(["KE", "GH"]);
  });
});

describe("creating an experiment", () => {
  it("takes each model's own inputs", () => {
    expect(CreateExperimentSchema.parse({ modelType: "reaction", brief: BRIEF, audience, inputs: reactionInputs() }).modelType).toBe("reaction");
    expect(CreateExperimentSchema.parse({ modelType: "market", brief: BRIEF, audience, inputs: marketInputs() }).modelType).toBe("market");
    expect(CreateExperimentSchema.parse({ modelType: "buyer_panel", brief: BRIEF, audience }).inputs).toEqual(InputsSchema.parse({}));
  });

  it("refuses another model's inputs", () => {
    expect(CreateExperimentSchema.safeParse({ modelType: "reaction", brief: BRIEF, audience, inputs: marketInputs() }).success).toBe(false);
    expect(CreateExperimentSchema.safeParse({ modelType: "market", brief: BRIEF, audience, inputs: reactionInputs() }).success).toBe(false);
    expect(CreateExperimentSchema.safeParse({ modelType: "reaction", brief: BRIEF, audience }).success).toBe(false);
  });
});

// ---------- Result blocks ----------

async function base(model = "buyer_panel"): Promise<J> {
  let t = Date.UTC(2026, 11, 4);
  const e = ENGINE_FACTORIES.mock({ now: () => t });
  const tenantId = randomUUID();
  const id = await e.createExperiment(testPlan({ tenantId, modelType: "buyer_panel", brief: BRIEF, audience: AudienceSchema.parse(audience), inputs: InputsSchema.parse({ options: ["A", "B"], personaCount: 10 }) }));
  t += 3_600_000;
  const r = structuredClone((await e.getResults({ tenantId, experimentId: id })).result) as J;
  r.runMetadata.modelType = model;
  return r;
}

const reactionBlock = (rounds = 2): J => ({
  announcementType: "price_rise",
  riskLevel: "high",
  riskReasons: ["Long-standing clients feel the rise breaks an unspoken promise."],
  groups: [
    { label: "Existing clients", kind: "customers", startSentiment: -10, endSentiment: -40, shares: { positive: 0.1, neutral: 0.3, negative: 0.6 }, summary: "Angry about timing.", topConcerns: ["Timing"], likelyActions: ["Ask for a discount"] },
    { label: "Bookkeepers", kind: "employees", startSentiment: 10, endSentiment: 20, shares: { positive: 0.5, neutral: 0.4, negative: 0.1 }, summary: "Relieved.", topConcerns: [], likelyActions: [] },
  ],
  timeline: Array.from({ length: rounds + 1 }, (_, i) => ({
    round: i, label: `Round ${i}`, sentiment: -10 - i * 5, groups: [{ group: "Existing clients", sentiment: -10 - i * 10 }, { group: "Bookkeepers", sentiment: 10 }], volume: 40 + i * 10, event: "Clients compare notes.",
  })),
  narratives: [{ rank: 1, label: "Greedy timing", detail: "Rise lands before tax season.", originGroup: "Existing clients", reach: 0.6, sentiment: -50, trend: "rising", exampleQuote: "Of course, right before tax season." }],
  influencers: [{ rank: 1, group: "Existing clients", role: "A long-time client who runs a local business network", influence: 80, stance: "negative", why: "Many peers follow their lead." }],
  backlash: { level: "high", triggers: ["No notice"], earlyWarningSigns: ["Cancellation questions"] },
  competitorResponses: [{ competitor: "Local firms", move: "Offer a price lock", likelihood: "medium", counter: "Lock current clients for 6 months" }],
  messaging: [{ rank: 1, group: "Existing clients", message: "Your price stays the same until June.", why: "Removes the timing complaint.", avoid: ["inflation"] }],
});

const marketBlock = (): J => ({
  horizonMonths: 24,
  price: { amount: 49, currency: "USD", period: "monthly", yearlyUsd: 588 },
  markets: [
    {
      rank: 1, name: "Kenya", kind: "country", countryCode: "KE", score: 72, verdict: "enter_now",
      reasons: [{ text: "Internet use is high for the region.", basis: "figure", evidenceId: "E4" }, { text: "Simulated owners adopted fast.", basis: "simulation" }],
      dimensions: Object.fromEntries(["purchasing", "affordability", "culturalFit", "techReadiness", "distribution", "regulation", "growth"].map((d) => [d, { score: 60, basis: "ai_judgement" }])),
      adoption: [{ month: 3, percent: 1 }, { month: 6, percent: 3 }],
      entryStrategy: { mode: "online_only", firstSteps: ["Partner with M-Pesa resellers"], channels: ["WhatsApp"], pricingAdvice: "Offer a local-currency plan." },
      prioritySegments: [{ segment: "Nairobi service firms", why: "Most digital." }],
      localisation: [{ area: "payments", need: "Mobile money" }],
      economicRisks: [{ risk: "Currency swings", level: "medium", basis: "figure" }],
      figures: [{ indicator: "IT.NET.USER.ZS", label: "Internet users", value: 40, unit: "% of population", year: 2023, evidenceId: "E4", countryLevel: false }],
    },
    {
      rank: 2, name: "Ghana", kind: "country", countryCode: "GH", score: 55, verdict: "enter_later",
      reasons: [{ text: "Smaller simulated uptake.", basis: "simulation" }],
      dimensions: Object.fromEntries(["purchasing", "affordability", "culturalFit", "techReadiness", "distribution", "regulation", "growth"].map((d) => [d, { score: 50, basis: "ai_judgement" }])),
      adoption: [{ month: 3, percent: 0.5 }],
      entryStrategy: { mode: "partner", firstSteps: [], channels: [], pricingAdvice: "Same price." },
      prioritySegments: [], localisation: [], economicRisks: [], figures: [],
    },
  ],
  crossMarketNotes: [],
});

const issues = (r: unknown) => { const v = validateResult(r); return v.ok ? [] : v.issues; };

async function reactionResult(): Promise<J> {
  const r = await base("reaction");
  r.runMetadata.rounds = 2;
  r.buyerProfile = null;
  r.reaction = reactionBlock(2);
  return r;
}
async function marketResult(): Promise<J> {
  const r = await base("market");
  r.evidence.push({ id: "E4", title: "World Bank, World Development Indicators: Kenya", url: "https://data.worldbank.org/country/KE", kind: "dataset" });
  r.market = marketBlock();
  return r;
}

describe("Reaction result block", () => {
  it("accepts a good reaction result with no buyer profile", async () => { expect(issues(await reactionResult())).toEqual([]); });

  it.each([
    ["no reaction block", (r: J) => { delete r.reaction; }],
    ["a buyer profile", async (r: J) => { r.buyerProfile = (await base()).buyerProfile; }],
    ["a market block as well", (r: J) => { r.market = marketBlock(); }],
    ["shares that don't add up", (r: J) => { r.reaction.groups[0].shares.positive = 0.5; }],
    ["a sentiment below -100", (r: J) => { r.reaction.groups[0].endSentiment = -120; }],
    ["a timeline one point short", (r: J) => { r.reaction.timeline.pop(); }],
    ["narratives out of rank", (r: J) => { r.reaction.narratives[0].rank = 2; }],
    ["an unknown risk level", (r: J) => { r.reaction.riskLevel = "extreme"; }],
    ["an influencer with a name field", (r: J) => { r.reaction.influencers[0].name = "Jane Doe"; }],
  ])("rejects %s", async (_l, spoil) => {
    const r = await reactionResult();
    await spoil(r);
    expect(issues(r).length).toBeGreaterThan(0);
  });
});

describe("Market result block", () => {
  it("accepts a good market result", async () => { expect(issues(await marketResult())).toEqual([]); });

  it("accepts no buyer profile (B2C, or no job titles)", async () => {
    const r = await marketResult();
    r.buyerProfile = null;
    expect(issues(r)).toEqual([]);
  });

  it.each([
    ["no market block", (r: J) => { delete r.market; }],
    ["a figure reason without an evidence id", (r: J) => { delete r.market.markets[0].reasons[0].evidenceId; }],
    ["a reason citing something that isn't an evidence id", (r: J) => { r.market.markets[0].reasons[0].evidenceId = "WB-KE"; }],
    ["a figure citing something that isn't an evidence id", (r: J) => { r.market.markets[0].figures[0].evidenceId = "https://example.com"; }],
    ["markets out of rank", (r: J) => { r.market.markets[1].rank = 3; }],
    ["an unknown verdict", (r: J) => { r.market.markets[0].verdict = "maybe"; }],
    ["a dimension missing", (r: J) => { delete r.market.markets[0].dimensions.regulation; }],
    ["an unknown basis", (r: J) => { r.market.markets[0].reasons[1].basis = "gut_feel"; }],
    ["two evidence items with the same id", (r: J) => { r.evidence.push({ id: "E4", title: "Copy", url: null, kind: "web" }); }],
  ])("rejects %s", async (_l, spoil) => {
    const r = await marketResult();
    spoil(r);
    expect(issues(r).length).toBeGreaterThan(0);
  });
});

describe("other models", () => {
  it("still need a buyer profile, and carry no reaction or market block", async () => {
    const r = await base();
    expect(issues(r)).toEqual([]);
    expect(issues({ ...r, buyerProfile: null }).length).toBeGreaterThan(0);
    expect(issues({ ...r, reaction: reactionBlock() }).length).toBeGreaterThan(0);
  });
});

// ---------- Market citations after the run (traceMarket) ----------

describe("Market citations are checked against the evidence we gathered", () => {
  const FIG = (cc: string, name: string, internet: number): CountryFigures => ({
    countryCode: cc, evidence: { id: `WB-${cc}`, title: `World Bank, World Development Indicators: ${name}`, url: worldBankUrl(cc), kind: "dataset" },
    figures: [{ indicator: "IT.NET.USER.ZS", label: "Internet users", value: internet, unit: "% of population", year: 2023 }],
  });
  const figures = [FIG("KE", "Kenya", 40), FIG("NG", "Nigeria", 45)]; // Ghana: no figures at all
  // As the research layer stored them: Kenya's World Bank item is E1, Nigeria's E2, a web source E3.
  const gathered = [
    { ref: "E1", title: "World Bank, World Development Indicators: Kenya", url: worldBankUrl("KE"), kind: "dataset" as const, publishedAt: null, retrievedAt: "2026-12-05" },
    { ref: "E2", title: "World Bank, World Development Indicators: Nigeria", url: worldBankUrl("NG"), kind: "dataset" as const, publishedAt: null, retrievedAt: "2026-12-05" },
    { ref: "E3", title: "Bookkeeping in West Africa", url: "https://example.com/report", kind: "web" as const, publishedAt: "2026-06-01", retrievedAt: "2026-12-05" },
  ];
  async function traced(spoil?: (m: J) => void) {
    const r = await marketResult();
    r.market.markets.push({ ...structuredClone(r.market.markets[0]), rank: 3, name: "Lagos", kind: "city", countryCode: "NG", figures: [], prioritySegments: [], reasons: [{ text: "Uptake looks good.", basis: "figure", evidenceId: "E2" }] });
    r.market.markets[0].reasons[0].evidenceId = "E1";
    r.market.markets[0].figures[0].evidenceId = "E1";
    spoil?.(r.market);
    const v = validateResult(r);
    if (!v.ok) throw new Error(v.issues.join("; "));
    return traceMarket(traceClaims(v.result, gathered), gathered, figures);
  }
  const by = (r: J, n: string) => r.market.markets.find((m: { name: string }) => m.name === n);

  it("keeps a figure reason that cites that market's own World Bank item, and shows our figures", async () => {
    const r = await traced();
    expect(by(r, "Kenya").reasons[0]).toMatchObject({ basis: "figure", evidenceId: "E1" });
    expect(by(r, "Kenya").figures).toEqual([{ indicator: "IT.NET.USER.ZS", label: "Internet users", value: 40, unit: "% of population", year: 2023, evidenceId: "E1", countryLevel: false }]);
    expect(by(r, "Lagos").reasons[0]).toMatchObject({ basis: "figure", evidenceId: "E2" });
    expect(by(r, "Lagos").figures.every((f: { countryLevel: boolean; evidenceId: string }) => f.countryLevel && f.evidenceId === "E2")).toBe(true);
    expect(by(r, "Ghana").figures).toEqual([]);
  });

  it("replaces figures the engine made up with ours", async () => {
    const r = await traced((m) => { m.markets[0].figures = [{ indicator: "X", label: "Made up", value: 99, unit: "%", year: 2024, evidenceId: "E1", countryLevel: false }]; });
    expect(r.market!.markets.flatMap((m) => m.figures).some((f) => f.label === "Made up")).toBe(false);
  });

  it("turns a figure-based claim into AI judgement when it cites anything but that market's own figures", async () => {
    const r = await traced((m) => {
      const g = m.markets.find((x: { name: string }) => x.name === "Ghana");
      g.reasons.unshift({ text: "Kenya's numbers apply here.", basis: "figure", evidenceId: "E1" }); // another country's
      g.reasons.unshift({ text: "A web report says so.", basis: "figure", evidenceId: "E3" }); // not a figure
      g.dimensions.affordability = { score: 90, basis: "figure" };
      g.economicRisks.push({ risk: "Inflation", level: "high", basis: "figure" });
      m.markets.find((x: { name: string }) => x.name === "Lagos").reasons.unshift({ text: "Kenya's numbers again.", basis: "figure", evidenceId: "E1" });
    });
    const ghana = by(r, "Ghana");
    expect(ghana.reasons.every((x: { basis: string; evidenceId?: string }) => x.basis !== "figure" && !x.evidenceId)).toBe(true);
    expect(ghana.dimensions.affordability.basis).toBe("ai_judgement");
    expect(ghana.economicRisks.every((x: { basis: string }) => x.basis !== "figure")).toBe(true);
    expect(by(r, "Lagos").reasons.filter((x: { basis: string }) => x.basis === "figure").map((x: { evidenceId: string }) => x.evidenceId)).toEqual(["E2"]);
  });

  it("keeps other citations only when they name gathered evidence", async () => {
    const r = await traced((m) => { m.markets[1].reasons = [{ text: "Report backs it.", basis: "simulation", evidenceId: "E3" }, { text: "Made-up source.", basis: "simulation", evidenceId: "E9" }]; });
    expect(by(r, "Ghana").reasons).toEqual([{ text: "Report backs it.", basis: "simulation", evidenceId: "E3" }, { text: "Made-up source.", basis: "simulation" }]);
  });

  it("lists our evidence only, with the simulation as E0", async () => {
    const r = await traced();
    expect(r.evidence.map((e) => e.id)).toEqual(["E0", "E1", "E2", "E3"]);
  });

  it("adds segment-fit and price-acceptance findings for cross-model validation", async () => {
    const r = await traced();
    expect(r.findings).toEqual(expect.arrayContaining([
      { dimension: "segment_fit", subject: "Nairobi service firms", value: 72, evidenceIds: [] },
      { dimension: "price_acceptance", subject: "USD 49 monthly", value: 57, evidenceIds: [] },
    ]));
  });
});
