/**
 * Demo engine: realistic made-up results in the standard ResearchResult shape, with no network, no LLM and no cost, so
 * the research screens can be built and tested before the engine services exist. Every result says plainly that it is
 * demo data (low confidence, a "Demo data" source), so it can never pass for real research.
 *
 * Stateless, like a Worker: the engine id carries everything the result needs (never shown to anyone), and progress is
 * worked out from the time the experiment was created. The same experiment always gives the same result.
 */
import { createHash, randomBytes } from "node:crypto";
import { EngineNotFound, type EngineOptions, type EngineRef, type EngineStatus, type ResearchEngine } from "../contract";
import { overallScore } from "../ad-test";
import {
  AD_DIMENSIONS, DIMENSIONS, MODEL_TYPES, MODEL_LABELS, PROTOCOL, isAdTestInputs, panelView,
  type AdDimension, type AdGoal, type MarketInputs, type ModelType, type ReactionInputs, type ResearchResultInput, type RunPlan, type Stage, type TranscriptInput,
} from "../types";
import { isIdeaTestInputs, priceLabel } from "../models/idea-test/inputs";
import { demoIdeaTest, type IdeaDemoState } from "../models/idea-test/demo";

/** How long a demo run pretends to take. */
export const MOCK_DURATION_MS = 120_000;

/** Every model runs the same protocol (shared research layer). */
export const MOCK_STAGES: Record<ModelType, readonly Stage[]> = Object.fromEntries(MODEL_TYPES.map((m) => [m, PROTOCOL])) as unknown as Record<ModelType, readonly Stage[]>;

type State = {
  v: 2; t: string; m: ModelType; s: number; c: number;
  o: string[]; g: string[]; pc: number; r: number; iv: number; mt: number;
  a: { i: string[]; z: string[]; l: string[]; j: string[] };
  /** Evidence refs the run may cite (up to 6), and persona objections by key (shortened). */
  e: string[];
  /** Ad test only: the goal and each ad's id and format (names are in o). No ad copy is kept in the id. */
  ad?: { g: AdGoal; ids: string[]; f: string[] };
  /** Idea test only: what the demo Idea test section needs. */
  x?: IdeaDemoState;
  /** Reaction: announcement type, groups (kind, label), competitor names. Seed documents are never carried here. */
  rx?: { at: string; st: { k: string; l: string }[]; cp: string[] };
  /** Market: product price and who it sells to, horizon, markets (name, kind, country). */
  y?: { pr: { amount: number; currency: string; period: string }; b2b: boolean; h: number; mk: { n: string; k: string; c: string }[] };
};

const encode = (s: State) => "rx_" + Buffer.from(JSON.stringify(s)).toString("base64url");
function decode(ref: EngineRef): State {
  if (!ref.experimentId.startsWith("rx_")) throw new EngineNotFound();
  let s: State;
  try { s = JSON.parse(Buffer.from(ref.experimentId.slice(3), "base64url").toString("utf8")); } catch { throw new EngineNotFound(); }
  if (s?.v !== 2 || s.t !== ref.tenantId || !MODEL_TYPES.includes(s.m)) throw new EngineNotFound();
  return s;
}

/** Small seeded random numbers, so the same experiment always reads the same. */
function rng(seed: number) {
  let x = seed >>> 0 || 1;
  const next = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
  return {
    next,
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)],
    shuffle: <T>(xs: readonly T[]) => { const a = [...xs]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; },
  };
}

const plain = (s: string, n = 80) => { const t = s.replace(/[.!?]+/g, "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t; };

const OBJECTIONS = [
  { label: "Price feels high for a small team", detail: "Buyers compare the monthly price with a part-time hire and want the saving spelled out.", severity: "high" },
  { label: "Worried it won't fit current tools", detail: "They need to know it works with the scheduling and phone systems they already use.", severity: "high" },
  { label: "Not sure customers will trust it", detail: "Some fear an automated answer will feel cold to long-standing customers.", severity: "medium" },
  { label: "Setup time", detail: "They can't spare staff for a long setup and want to be live within a week.", severity: "medium" },
  { label: "Locked into a long contract", detail: "Annual terms make them nervous until they have seen results.", severity: "medium" },
  { label: "Where the data goes", detail: "They ask who can see customer details and how long they are kept.", severity: "high" },
  { label: "Wants proof from a business like theirs", detail: "A case study from a similar business would move them more than any feature list.", severity: "low" },
  { label: "Staff may push back", detail: "Front-line staff might see it as a threat rather than help.", severity: "low" },
] as const;

const THEMES = [
  { label: "Missed revenue is the real pain", detail: "Most personas could name work they lost last month because nobody followed up in time.", severity: "high" },
  { label: "Speed to value matters more than features", detail: "Buyers care about the first week, not the roadmap.", severity: "medium" },
  { label: "Trust is earned with proof", detail: "Named customers and real numbers beat claims.", severity: "medium" },
  { label: "Owners and managers buy for different reasons", detail: "Owners talk about revenue; managers talk about workload and fewer interruptions.", severity: "low" },
  { label: "Monthly terms lower the barrier", detail: "A cancel-any-time option makes a first yes much easier.", severity: "medium" },
  { label: "Peers drive the decision", detail: "Several would ask a peer or their industry group before buying.", severity: "low" },
] as const;

const FIRST = [
  "Interesting, but I need to see what it costs against what I lose today.",
  "This solves a problem I have every single week.",
  "I like the idea, I'm just not sure my team would use it.",
  "We tried something like this before and it didn't stick.",
  "If it really works with our current system, I'm in.",
  "Sounds good on paper. Show me a business like mine using it.",
];
const QUOTES = [
  "If it pays for itself in the first month, I don't need convincing.",
  "My biggest worry is the setup, not the price.",
  "I'd want to try it for a few weeks before I sign anything long.",
  "Our customers are loyal; I can't risk annoying them.",
  "Honestly, anything that stops the phone ringing during busy hours is worth a look.",
  "I'd ask two people I trust before I buy this.",
];
const STANCES = ["strong_yes", "yes", "yes", "neutral", "neutral", "no", "strong_no"] as const;
const POSITION: Record<(typeof STANCES)[number], string> = {
  strong_yes: "Would buy now and recommend it to peers.",
  yes: "Would buy after a short trial.",
  neutral: "Open to it, but needs proof from a similar business first.",
  no: "Not now; the price and setup outweigh the benefit today.",
  strong_no: "Would not buy; doesn't trust it with customers.",
};
const DEFAULT_TITLES = ["Owner", "Operations manager", "Office manager"];
const SIZE = /(\d[\d,]*)\s*[–-]\s*(\d[\d,]*)/;

function companySize(sizes: string[]) {
  const m = sizes.map((s) => s.match(SIZE)).find(Boolean);
  if (!m) return { minEmployees: 11, maxEmployees: 200, label: "11–200" };
  const lo = Number(m[1].replace(/,/g, "")) || 1, hi = Number(m[2].replace(/,/g, "")) || lo;
  return { minEmployees: Math.max(1, Math.min(lo, hi)), maxEmployees: Math.max(lo, hi), label: `${Math.min(lo, hi)}–${Math.max(lo, hi)}` };
}

type Shifty = { initialStance: (typeof STANCES)[number]; finalStance: (typeof STANCES)[number] };
const countOf = (xs: (typeof STANCES)[number][]) => ({ strong_yes: 0, yes: 0, neutral: 0, no: 0, strong_no: 0, ...Object.fromEntries(
  ["strong_yes", "yes", "neutral", "no", "strong_no"].map((k) => [k, xs.filter((x) => x === k).length])) });
/** Reaction: a timeline across rounds (each persona moves one step at a time). Others: before and after. */
function shift(m: ModelType, rounds: number, ps: Shifty[]) {
  const order = ["strong_no", "no", "neutral", "yes", "strong_yes"] as const;
  const before = { round: 0, label: "Before discussion", counts: countOf(ps.map((p) => p.initialStance)) };
  const after = (round: number, label: string) => ({ round, label, counts: countOf(ps.map((p) => p.finalStance)) });
  if (m !== "reaction" || rounds < 2) return [before, after(1, "After discussion")];
  const mid = Array.from({ length: rounds - 1 }, (_, i) => ({ round: i + 1, label: `Round ${i + 1}`, counts: countOf(ps.map((p) => {
    const a = order.indexOf(p.initialStance as never), b = order.indexOf(p.finalStance as never);
    const step = Math.round(a + ((b - a) * (i + 1)) / rounds);
    return order[step];
  })) }));
  return [before, ...mid, after(rounds, `Round ${rounds}`)];
}

function build(s: State, durationMs: number): ResearchResultInput {
  const r = buildCommon(s, durationMs);
  if (s.m === "reaction" && s.rx) return withReaction(r, s);
  if (s.m === "market" && s.y) return withMarket(r, s);
  return r;
}

const GROUP_ACTIONS: Record<string, string[]> = {
  customers: ["Ask for a discount or a price lock", "Compare alternatives", "Post about it in local groups"],
  employees: ["Ask how to explain it to clients", "Share it with friends in the trade"],
  competitors: ["Undercut the new price", "Target your clients with a switching offer"],
  media: ["Write a short local story", "Ask for a comment"],
  communities: ["Discuss it in neighbourhood groups"],
  investors: ["Ask about the effect on churn"],
  partners: ["Ask whether their terms change"],
  other: ["Watch and wait"],
};
const NARRATIVES = [
  { label: "Bad timing", detail: "People connect the announcement to a moment when they feel squeezed." },
  { label: "Fair if explained", detail: "Those who saw the reasons say it is reasonable." },
  { label: "Loyal customers pay for new ones", detail: "Long-standing customers feel they fund growth they don't benefit from." },
  { label: "Still better than the alternatives", detail: "Comparisons with competitors calm part of the conversation." },
  { label: "Quality worries", detail: "Some read the change as a sign that service will slip." },
];

/** Reaction demo: groups, a timeline per round, narratives and messaging, all clearly demo data. */
function withReaction(base: ResearchResultInput, s: State): ResearchResultInput {
  const r = rng(s.s ^ 0x5eed);
  const x = s.rx!;
  const groups = x.st.map((g) => {
    const start = r.int(-30, 30), end = Math.max(-100, Math.min(100, start + r.int(-40, 25)));
    const neg = Math.round(Math.min(0.9, Math.max(0.05, (50 - end) / 150)) * 100) / 100;
    const pos = Math.round(Math.min(0.9 - neg, Math.max(0.05, (end + 50) / 200)) * 100) / 100;
    return {
      label: g.l, kind: g.k as never, startSentiment: start, endSentiment: end,
      shares: { positive: pos, neutral: Math.round((1 - pos - neg) * 100) / 100, negative: neg },
      summary: end < start ? `${g.l} grew more negative as the conversation spread.` : `${g.l} warmed up once the reasons were shared.`,
      topConcerns: r.shuffle(OBJECTIONS).slice(0, 2).map((o) => o.label),
      likelyActions: (GROUP_ACTIONS[g.k] ?? GROUP_ACTIONS.other).slice(0, 2),
    };
  });
  const timeline = Array.from({ length: s.r + 1 }, (_, i) => {
    const f = s.r ? i / s.r : 1;
    const per = groups.map((g) => ({ group: g.label, sentiment: Math.round(g.startSentiment + (g.endSentiment - g.startSentiment) * f) }));
    return {
      round: i, label: i === 0 ? "First reactions" : `Round ${i}`,
      sentiment: Math.round(per.reduce((n, p) => n + p.sentiment, 0) / per.length),
      groups: per, volume: Math.min(100, 20 + Math.round(60 * Math.sin(Math.PI * Math.min(1, f + 0.15)))),
      event: i === 0 ? "Each person reacts alone, before talking to anyone." : `Round ${i}: reactions spread between groups (demo data).`,
    };
  });
  const worst = [...groups].sort((a, b) => a.endSentiment - b.endSentiment)[0];
  const avgEnd = groups.reduce((n, g) => n + g.endSentiment, 0) / groups.length;
  const risk = avgEnd < -40 ? "critical" : avgEnd < -15 ? "high" : avgEnd < 10 ? "medium" : "low";
  const narratives = r.shuffle(NARRATIVES).slice(0, 3).map((n, i) => ({
    rank: i + 1, label: n.label, detail: n.detail, originGroup: r.pick(groups).label, reach: Math.round(r.int(20, 80)) / 100,
    sentiment: r.int(-60, 30), trend: r.pick(["rising", "steady", "fading"] as const), exampleQuote: r.pick(QUOTES),
  }));
  const toScore = (v: number) => Math.round((v + 100) / 2);
  const ordered = [...groups].sort((a, b) => b.endSentiment - a.endSentiment);
  return {
    ...base,
    verdict: `In this demo reaction, opinion ends ${avgEnd < 0 ? "negative" : "positive"} overall, with ${worst.label} the least supportive group.`,
    scores: groups.map((g) => ({ kind: "segment" as const, label: g.label, score: toScore(g.endSentiment), n: s.pc })),
    segments: {
      best: ordered.slice(0, 1).map((g) => ({ segment: g.label, score: toScore(g.endSentiment), why: "Ended the most supportive of all groups." })),
      worst: ordered.slice(-1).map((g) => ({ segment: g.label, score: toScore(g.endSentiment), why: "Ended the least supportive and spread the most criticism." })),
    },
    suggestedTests: [
      { name: "Tell one group first", method: "survey" as const, hypothesis: `Sharing the reasons with ${plain(worst.label, 60)} first softens the reaction.`, successMetric: "Fewer than 1 in 10 ask to cancel in the first week", effort: "low" as const },
      { name: "Message test", method: "cold_email" as const, hypothesis: "Leading with what stays the same beats leading with the change.", successMetric: "Replies are mostly neutral or positive", effort: "low" as const },
    ],
    buyerProfile: null,
    reaction: {
      announcementType: x.at as never,
      riskLevel: risk,
      riskReasons: [`${worst.label} ended at ${worst.endSentiment} out of 100.`, "Demo data from the test engine, not a real simulation."],
      groups,
      timeline,
      narratives,
      influencers: groups.slice(0, 3).map((g, i) => ({
        rank: i + 1, group: g.label, role: `A well-connected member of ${plain(g.label, 60).toLowerCase()}`, influence: 80 - i * 15,
        stance: g.endSentiment > 10 ? "positive" as const : g.endSentiment < -10 ? "negative" as const : "neutral" as const, why: "Others in the group repeat what they say.",
      })),
      backlash: { level: risk, triggers: ["Learning about it from someone else first"], earlyWarningSigns: ["Questions about cancelling", "Screenshots shared in groups"] },
      competitorResponses: x.cp.map((c) => ({ competitor: c, move: "Offer a switching discount to your customers", likelihood: "medium" as const, counter: "Thank loyal customers before competitors can approach them" })),
      messaging: groups.slice(0, 3).map((g, i) => ({
        rank: i + 1, group: g.label, message: `Explain what ${plain(g.label, 40).toLowerCase()} keep, then what changes and why.`, why: "Leading with what stays the same reduced the spread of criticism.", avoid: ["unfortunately"],
      })),
    },
  };
}

const ENTRY_MODES = ["direct", "partner", "distributor", "online_only", "pilot_city"] as const;

/** Market demo: every input market ranked. Every reason is AI judgement, so the demo can never pass for real figures. */
function withMarket(base: ResearchResultInput, s: State): ResearchResultInput {
  const r = rng(s.s ^ 0xbeef);
  const y = s.y!;
  const scored = y.mk.map((m) => ({ m, score: r.int(30, 85) })).sort((a, b) => b.score - a.score);
  const yearlyUsd = y.pr.currency === "USD" ? y.pr.amount * (y.pr.period === "monthly" ? 12 : 1) : null;
  const markets = scored.map(({ m, score }, i) => ({
    rank: i + 1, name: m.n, kind: m.k as never, countryCode: m.c, score,
    verdict: score >= 65 ? "enter_now" as const : score >= 45 ? "enter_later" as const : "avoid" as const,
    reasons: [
      { text: `Simulated demand in ${plain(m.n, 40)} is ${score >= 65 ? "strong" : score >= 45 ? "moderate" : "weak"} at this price (demo).`, basis: "ai_judgement" as const },
      { text: "Demo data from the test engine, not real figures.", basis: "ai_judgement" as const },
    ],
    dimensions: Object.fromEntries(DIMENSIONS.map((d) => [d, { score: Math.max(0, Math.min(100, score + r.int(-15, 15))), basis: "ai_judgement" as const }])) as never,
    adoption: Array.from({ length: y.h / 3 }, (_, q) => ({ month: (q + 1) * 3, percent: Math.round(score / 10 * (1 - Math.exp(-(q + 1) / 3)) * 10) / 10 })),
    entryStrategy: { mode: r.pick(ENTRY_MODES), firstSteps: ["Run a small pilot with five local customers", "Find one local partner"], channels: ["Online", "Partners"], pricingAdvice: "Offer a local-currency price close to your current one." },
    prioritySegments: [{ segment: plain(base.buyerProfile?.jobTitles[0] ?? "Early adopters", 100), why: "Moved first in the simulated market (demo)." }],
    localisation: [{ area: "payments" as const, need: "Accept the local payment methods people use most." }],
    economicRisks: [{ risk: "Currency swings change your real price", level: "medium" as const, basis: "ai_judgement" as const }],
    figures: [],
  }));
  const top = markets[0];
  const enterNow = markets.filter((m) => m.verdict === "enter_now").map((m) => m.name);
  const bp = base.buyerProfile && y.b2b && s.a.j.length ? { ...base.buyerProfile, locations: (enterNow.length ? enterNow : [top.name]).slice(0, 10) } : null;
  return {
    ...base,
    verdict: `In this demo market comparison, ${plain(top.name, 40)} ranks first with a score of ${top.score} out of 100.`,
    scores: markets.map((m) => ({ kind: "segment" as const, label: m.name, score: m.score, n: Math.round(s.pc / y.mk.length) })),
    segments: {
      best: markets.slice(0, 1).map((m) => ({ segment: m.name, score: m.score, why: "Highest simulated uptake at this price (demo)." })),
      worst: markets.slice(-1).map((m) => ({ segment: m.name, score: m.score, why: "Lowest simulated uptake at this price (demo)." })),
    },
    buyerProfile: bp,
    market: { horizonMonths: y.h as 12 | 24 | 36, price: { ...y.pr, period: y.pr.period as never, yearlyUsd }, markets, crossMarketNotes: ["Demo data: rankings are made up to build and test screens."] },
  };
}

function buildCommon(s: State, durationMs: number): ResearchResultInput {
  const r = rng(s.s);
  const titles = s.a.j.length ? s.a.j : DEFAULT_TITLES;
  const where = s.a.l.length ? s.a.l : ["your main market"];
  const industry = s.a.i[0] ?? "your industry";
  const label = MODEL_LABELS[s.m].name.toLowerCase();

  // Scores: per option when there are options, else per segment, else per job title.
  const kind = s.o.length ? "option" as const : "segment" as const;
  const labels = s.o.length ? s.o : s.g.length ? s.g : titles.slice(0, 4);
  const scores = labels.map((l) => ({ kind, label: l, score: r.int(38, 86), n: s.pc }));
  const top = () => [...scores].sort((a, b) => b.score - a.score)[0];
  let best = top();

  // Personas: up to 12 shown, whatever the panel size.
  const objectionPool = r.shuffle(OBJECTIONS).slice(0, 5);
  const personaSegs = s.g.length ? s.g : titles;
  const personaReactions = Array.from({ length: Math.min(s.pc, 12) }, (_, i) => {
    const stance = r.pick(STANCES);
    const objs = r.shuffle(objectionPool).slice(0, r.int(1, 3));
    const title = titles[i % titles.length];
    const initial = r.pick(STANCES);
    const first = r.pick(FIRST);
    return {
      segment: personaSegs[i % personaSegs.length],
      initialStance: initial,
      reasoning: `Demo reasoning. Started at "${initial.replace("_", " ")}": ${first} After hearing the group, ended at "${stance.replace("_", " ")}". Main concern: ${objs[0].label.toLowerCase()}.`,
      interview: [
        { question: "What would make you say yes today?", answer: `Seeing ${objs[0].label.toLowerCase().replace(/^worried /, "")} handled, ideally by a business like mine.` },
        { question: "What did the group change for you?", answer: stance === initial ? "Not much; I held my view." : "Hearing how others use it moved me." },
      ],
      personaId: `P${String(i + 1).padStart(2, "0")}`,
      summary: `${title} at a ${r.pick(["small", "growing", "busy", "two-site", "family-run"])} ${industry.toLowerCase()} business in ${r.pick(where)}.`,
      firstReaction: first,
      finalStance: stance,
      finalPosition: POSITION[stance],
      quote: r.pick(QUOTES),
      objections: objs.map((o) => o.label),
    };
  });

  // Objections ranked by severity, then by how many personas raised them.
  const sev = { high: 3, medium: 2, low: 1 } as const;
  const objections = objectionPool
    .map((o) => ({ ...o, frequency: Math.round((personaReactions.filter((p) => p.objections.includes(o.label)).length / personaReactions.length) * 100) / 100 }))
    .filter((o) => o.frequency > 0)
    .sort((a, b) => sev[b.severity] - sev[a.severity] || b.frequency - a.frequency)
    .map((o, i) => ({ rank: i + 1, label: o.label, detail: o.detail, frequency: o.frequency, severity: o.severity, evidenceIds: i === 0 && s.e.length ? [s.e[0]] : [] }));
  const themes = r.shuffle(THEMES).slice(0, 4)
    .map((t) => ({ ...t, frequency: Math.round(r.int(25, 90)) / 100 }))
    .sort((a, b) => sev[b.severity] - sev[a.severity] || b.frequency - a.frequency)
    .map((t, i) => ({ rank: i + 1, label: t.label, detail: t.detail, frequency: t.frequency, severity: t.severity, evidenceIds: i < 2 && s.e.length ? [s.e[(i + 1) % s.e.length]] : [] }));

  const segs = (s.g.length ? s.g : [...titles.slice(0, 2), ...(s.a.z.length ? s.a.z.map((z) => `${z} staff`) : ["Multi-site businesses", "Solo operators"])]).slice(0, 6);
  const ordered = r.shuffle(segs).map((g) => ({ segment: g, score: r.int(30, 88) })).sort((a, b) => b.score - a.score);
  const half = Math.max(1, Math.floor(ordered.length / 2));
  const topObjection = objections[0]?.label.toLowerCase() ?? "price";

  // Stays under the token cap the business accepted, as a real engine must.
  const adTest = s.ad ? buildAdTest(s, r, segs) : undefined;
  if (adTest) {
    // One overall score per ad, the same numbers as the ad block.
    for (const sc of scores) sc.score = Math.round(adTest.ads.find((x) => x.name === sc.label)?.overall ?? sc.score);
    best = top(); // the scores changed, so the verdict names the ad that is now first on the scoreboard
  }
  const prompt = Math.floor(s.mt * (0.35 + r.next() * 0.15)), completion = Math.floor(s.mt * (0.1 + r.next() * 0.05));
  const cite = (k: number) => (s.e.length ? [s.e[k % s.e.length]] : []);
  const ideaTest = s.x ? demoIdeaTest(s.x, r, { personaCount: s.pc, segments: ordered.map((g) => g.segment), topObjection: objections[0]?.label ?? "Price" }) : undefined;
  if (ideaTest) {
    // An Idea test scores each tested price by the share who would buy at it.
    const x = s.x!;
    scores.splice(0, scores.length, ...ideaTest.pricing.points.map((p) => ({ kind: "option" as const, label: priceLabel(p.price, x.cur, x.pm, x.u), score: Math.round(p.purchaseRate * 100), n: s.pc })));
  }
  return {
    ...(ideaTest ? { ideaTest } : {}),
    verdict: ideaTest
      ? `In this demo idea test, ${Math.round(ideaTest.viability.demandShare * 100)}% would buy at the proposed price and ${priceLabel(ideaTest.pricing.recommendedPrice, s.x!.cur, s.x!.pm, s.x!.u)} earned the most.`
      : `In this demo ${label}, "${plain(best.label)}" did best with a score of ${best.score} out of 100, mainly with ${plain(titles[0], 40).toLowerCase()}s in ${plain(where[0], 40)}.`,
    confidence: {
      level: "low",
      reasons: [
        "Demo data from the test engine: made up to build and test screens, not a real simulation.",
        `${s.pc} simulated personas over ${s.r} round${s.r === 1 ? "" : "s"}.`,
      ],
      evidenceIds: cite(0),
    },
    scores,
    personaReactions,
    themes,
    objections,
    segments: {
      best: ordered.slice(0, Math.min(2, half)).map((g, i) => ({ ...g, why: `Felt the problem most and raised fewer concerns about ${topObjection}.`, evidenceIds: i === 0 ? cite(2) : [] })),
      worst: ordered.slice(-Math.min(2, ordered.length - half || 1)).reverse().map((g) => ({ ...g, why: `Raised ${topObjection} most often and wanted proof first.` })),
    },
    recommendations: [
      { rank: 1, change: `Answer "${objections[0]?.label ?? "price"}" on the first screen, with a number.`, why: "It was the most serious objection and came up early in most conversations.", expectedImpact: "high" as const, evidenceIds: cite(1),
        lever: "message" as const, proposal: `Lead with a plain answer to "${objections[0]?.label ?? "price"}", backed by one number.` },
      { rank: 2, change: "Add one short case study from a business of the same size and type.", why: "Personas who heard proof from a peer moved towards yes in the group round.", expectedImpact: "high" as const,
        lever: "message" as const, proposal: "Add a three-line case study from a business of the same size and type." },
      { rank: 3, change: "Offer a monthly plan with no long contract for the first three months.", why: "Commitment worries stopped several otherwise positive buyers.", expectedImpact: "medium" as const,
        lever: "offer" as const, proposal: "Monthly plan, cancel any time, for the first three months." },
      { rank: 4, change: "Show the setup steps and how long each takes.", why: "Setup time was a quiet worry for managers rather than owners.", expectedImpact: "low" as const,
        lever: "feature" as const, proposal: "Show the setup steps, with how long each one takes." },
    ],
    opinionShift: shift(s.m, s.r, personaReactions),
    suggestedTests: [
      { name: "Headline test", method: "landing_page" as const, hypothesis: `Leading with "${plain(best.label, 60)}" lifts sign-ups against the current page.`, successMetric: "Sign-up rate up by a fifth or more over two weeks", effort: "low" as const },
      { name: "Objection-first email", method: "cold_email" as const, hypothesis: `Naming "${plain(objections[0]?.label ?? "price", 60)}" in line one raises replies.`, successMetric: "Reply rate up by a quarter on 200 sends", effort: "low" as const },
      { name: "Discovery call script", method: "call_script" as const, hypothesis: "Asking about missed work in the first minute lengthens calls and books more demos.", successMetric: "Demo booked on one call in five", effort: "medium" as const },
    ],
    buyerProfile: {
      industries: s.a.i.slice(0, 10),
      companySize: companySize(s.a.z),
      locations: s.a.l.slice(0, 10),
      jobTitles: titles.slice(0, 15),
      signals: [
        { kind: "hiring" as const, detail: `Hiring for front-line roles such as ${plain(titles[titles.length - 1], 40).toLowerCase()}` },
        { kind: "expanding" as const, detail: "Opening a new location or adding services" },
        { kind: "website" as const, detail: "Website has no online booking or chat" },
      ],
    },
    evidence: [
      { id: "E1", title: "Demo data: generated by the test engine", url: null, kind: "simulation" as const },
      { id: "E2", title: "Your brief and audience", url: null, kind: "business_data" as const },
      { id: "E3", title: "Sample web source (demo link)", url: "https://example.com/research/sample-source", kind: "web" as const },
    ],
    runMetadata: {
      modelType: s.m,
      engine: "mock",
      engineCommit: "mock-0000000",
      llmModel: "mock-llm",
      personaCount: s.pc,
      rounds: s.r,
      tokens: { prompt, completion, total: prompt + completion },
      cost: { amountCents: 0, currency: "USD" },
      durationMs,
    },
    ...(adTest ? { adTest } : {}),
  };
}

const STRENGTHS = ["Stops the scroll with a clear promise", "Speaks to a pain the buyer feels today", "Easy to understand in two seconds",
  "The offer feels low-risk", "Sounds like a business they would trust", "Stands apart from what competitors say"];
const WEAKNESSES = ["The benefit is buried below the fold", "Feels generic next to competitors", "No proof behind the claim",
  "The call to action is vague", "Too much text for a feed", "The offer is easy to forget"];
const AD_OBJECTIONS = ["Sounds too good to be true", "Not clear what it costs", "I've seen this claim before", "Doesn't say who it's for", "Worried about the setup"];

/** Demo ad block: seeded dimension scores, goal-weighted overall, rewrites of the top 3, a shortlist of 2 or 3. */
function buildAdTest(s: State, r: ReturnType<typeof rng>, segs: string[]) {
  const ad = s.ad!;
  const scored = ad.ids.map((id, i) => {
    const dims = Object.fromEntries(AD_DIMENSIONS.map((d) => [d, r.int(30, 92)])) as Record<AdDimension, number>;
    return { adId: id, name: s.o[i], format: ad.f[i], dims, overall: overallScore(dims, ad.g), objectionRate: Math.round(r.int(10, 70)) / 100 };
  }).sort((a, b) => b.overall - a.overall);
  const ads = scored.map((x, i) => ({
    rank: i + 1, adId: x.adId, name: plain(x.name, 80) || x.adId, overall: x.overall, dimensions: { ...x.dims, objectionRate: x.objectionRate },
    strengths: r.shuffle(STRENGTHS).slice(0, 2), weaknesses: r.shuffle(WEAKNESSES).slice(0, 2), topObjections: r.shuffle(AD_OBJECTIONS).slice(0, 2),
    movedInDiscussion: r.pick(["up", "down", "none"] as const),
  }));
  const top = ads.slice(0, Math.min(3, ads.length));
  const rewrites = top.map((a) => ({
    ofAdId: a.adId,
    headline: `Demo rewrite of ${plain(a.name, 60)}: lead with the result, not the feature`,
    body: "Demo rewrite: name the problem in the first line, add one number as proof, then a single clear action.",
    cta: "See how it works",
    whatChanged: [`Fixes the weakest point: ${a.weaknesses[0].toLowerCase()}`, `Answers "${a.topObjections[0]}"`],
  }));
  const metric = { clicks: "Click-through rate", sign_ups: "Sign-up rate", purchases: "Purchase rate" }[ad.g];
  const shortlist = [
    { adId: top[0].adId, why: "Highest overall score in the simulation.", hypothesis: `"${plain(top[0].name, 60)}" beats the others on ${metric.toLowerCase()}.`, successMetric: `${metric} over 1,000 impressions` },
    { rewriteOf: top[0].adId, why: "The rewrite fixes the top ad's weakest point, so it tests whether that fix matters.", hypothesis: "The rewrite lifts results over the original.", successMetric: `${metric} over 1,000 impressions` },
    ...(top[1] ? [{ adId: top[1].adId, why: "A different angle from the leader, so the test teaches you something either way.", hypothesis: `"${plain(top[1].name, 60)}" wins with a different segment.`, successMetric: `${metric} by segment` }] : []),
  ];
  const segmentDifferences = segs.slice(0, 4).map((g) => {
    const order = r.shuffle(ads);
    return { segment: g, bestAdId: order[0].adId, worstAdId: order[order.length - 1].adId, note: `Demo data: ${plain(g, 40)} reacted most to ${plain(order[0].name, 40)}.` };
  });
  return { goal: ad.g, ads, segmentDifferences, rewrites, shortlist };
}

/** The protocol as it happened in the demo: every persona alone, then each round, the critic, the interviews, synthesis. */
function transcript(s: State): TranscriptInput {
  const r = rng(s.s ^ 0x5bd1e995);
  const keys = Array.from({ length: s.pc }, (_, i) => `P${String(i + 1).padStart(2, "0")}`);
  const cite = (k: number) => (s.e.length ? [s.e[k % s.e.length]] : []);
  return {
    stages: [
      { stage: "individual_evaluation", entries: keys.map((k, i) => ({ speaker: k, text: `Demo: first reaction on my own. ${r.pick(FIRST)}`, cites: i % 3 === 0 ? cite(i) : [] })) },
      { stage: "group_discussion", entries: Array.from({ length: s.r }, (_, round) => keys.slice(0, Math.min(keys.length, 8)).map((k) => ({ speaker: k, round: round + 1, text: `Demo, round ${round + 1}: ${r.pick(QUOTES)}`, cites: [] }))).flat() },
      { stage: "adversarial_review", entries: [
        { speaker: "critic", text: "Demo critic: the leading conclusion leans on simulated opinion; which claims have outside evidence behind them?", cites: [] },
        { speaker: keys[0], text: "Demo: the price concern is backed by the sales history; the rest is our opinion.", cites: cite(0) },
      ] },
      { stage: "interviews", entries: keys.slice(0, Math.max(1, s.iv)).map((k) => ({ speaker: k, text: `Demo interview: ${r.pick(QUOTES)}`, cites: [] })) },
      { stage: "synthesising", entries: [{ speaker: "moderator", text: "Demo: findings combined into the result.", cites: [] }] },
    ],
  };
}

/** The demo engine: deterministic, no network and no cost. Used until real engines are connected, and in tests. */
export function mockEngine(o: EngineOptions & { durationMs?: number; seed?: number } = {}): ResearchEngine {
  const now = o.now ?? Date.now;
  const durationMs = o.durationMs ?? MOCK_DURATION_MS;
  const status = (s: State): EngineStatus => {
    const frac = Math.max(0, now() - s.c) / durationMs;
    if (frac >= 1) return { status: "complete", percent: 100 };
    const stages = MOCK_STAGES[s.m];
    return { status: stages[Math.min(stages.length - 1, Math.floor(frac * stages.length))], percent: Math.min(99, Math.floor(frac * 100)) };
  };
  return {
    key: "mock",
    modelTypes: MODEL_TYPES,
    async createExperiment(plan: RunPlan) {
      if (!MODEL_TYPES.includes(plan.modelType)) throw new Error("Unknown research model");
      if (!plan.focusGroup.personas.length) throw new Error("No approved personas");
      const inputs = plan.inputs;
      if (plan.modelType === "idea_test" && !isIdeaTestInputs(inputs)) throw new Error("An Idea test needs its own inputs");
      // Seeded by the brief plus a random part, so two runs of the same brief differ a little, like real simulations.
      // A test that needs the same result every time passes `seed`: at random, now and then all 10 personas say yes.
      const seed = o.seed ?? createHash("sha256").update(plan.brief).update(randomBytes(8)).digest().readUInt32BE(0);
      const a = plan.audience;
      if ((plan.modelType === "ad_test") !== isAdTestInputs(inputs)) throw new Error("These inputs are for another research model");
      const st: State = {
        ...(isAdTestInputs(inputs) ? { ad: { g: inputs.goal, ids: inputs.ads.map((x) => x.id), f: inputs.ads.map((x) => x.format) } } : {}),
        v: 2, t: plan.tenantId, m: plan.modelType, s: seed, c: now(), o: panelView(inputs).options, g: plan.focusGroup.groups.map((g) => g.name).slice(0, 8),
        pc: plan.focusGroup.personas.length, r: plan.protocol.rounds, iv: plan.protocol.interviews, mt: Math.max(1000, plan.limits.maxTokens),
        a: { i: a.industries, z: a.companySizes, l: a.locations, j: a.jobTitles }, e: plan.evidence.slice(0, 6).map((x) => x.ref),
        x: plan.modelType === "idea_test" && isIdeaTestInputs(inputs) ? {
          mk: inputs.market, cur: inputs.pricing.currency, pm: inputs.pricing.model, u: inputs.pricing.unit, pp: inputs.pricing.proposedPrice,
          pts: inputs.pricing.pricePoints, h: inputs.horizonMonths, f: inputs.features, alt: inputs.alternatives.map((a) => a.name),
        } : undefined,
      };
      if (plan.modelType === "reaction") {
        const x = inputs as ReactionInputs;
        st.rx = { at: x.announcementType, st: x.stakeholders.map((g) => ({ k: g.kind, l: g.label })), cp: x.competitors.map((c) => c.name) };
      }
      if (plan.modelType === "market") {
        const y = inputs as MarketInputs;
        st.y = { pr: y.product.price, b2b: y.product.sells === "b2b", h: y.horizonMonths, mk: y.markets.map((m) => ({ n: m.name, k: m.kind, c: m.countryCode })) };
      }
      return encode(st);
    },
    async run(ref) { decode(ref); },
    async getStatus(ref) { return status(decode(ref)); },
    async getResults(ref) {
      const s = decode(ref);
      if (status(s).status !== "complete") throw new Error("The run hasn't finished yet");
      return { result: build(s, durationMs), transcript: transcript(s) };
    },
    async cancel() { /* nothing is running anywhere: the research module records the cancel */ },
    async ask(ref, personaIds, question) {
      const st = decode(ref);
      if (status(st).status !== "complete") throw new Error("The run hasn't finished yet");
      const people = build(st, durationMs).personaReactions;
      const chosen = personaIds === "all" ? people.slice(0, 6) : people.filter((p) => personaIds.includes(p.personaId));
      // Demo answers built from each persona's own stance and concern; the question is only echoed as a short topic.
      const topic = plain(question, 60).toLowerCase();
      return chosen.map((p) => ({
        personaId: p.personaId,
        answer: `Demo answer. On "${topic}": ${POSITION[p.finalStance]} My main concern is still ${p.objections[0].toLowerCase()}.`,
      }));
    },
  };
}
