/**
 * Biases and improvements for the results page (2026-12-10). Pure: no database, no model, no network, so the same
 * result always gives the same answer and the screens never wait on anything.
 *
 *  - How the focus group leans: buyer biases spotted in the simulated people's own words (their reasoning, reactions,
 *    quotes and objections), each with the share of the group showing it and one example line. Nothing is named that
 *    can't be pointed to.
 *  - Where the research could be off: honest limits of what the people were built from (how much public discussion
 *    there was, whether it leaned to complaints, how it was read, which country), each with what we did about it.
 *  - Up to three improvements: the result's recommendations with the most expected impact, each tied to the bias or
 *    objection it answers, with an estimate made before running: the positive share now, about where it should land,
 *    a likely range, and which people it should move.
 *
 * How the estimate works: each person who isn't already positive and shows what the change answers gets a chance of
 * changing their mind. The chance is lower the more firmly they said no, and scaled by the change's expected impact.
 * The chances add up to the expected share; the range is a 95% interval around it. When earlier reruns exist, the
 * chances are scaled by how earlier estimates compared with what really happened (calibration, from step 5).
 */
import { byImpact } from "./results-view";
import type { DiscussionSummary } from "./discussions";
import type { BusinessResult, Stance } from "./types";

/** The buyer biases research checks for. */
export const BIAS_KINDS = ["status_quo", "price_anchor", "loss_aversion", "social_proof", "new_vendor_distrust", "authority"] as const;
/** One kind of bias the focus group can show. */
export type BiasKind = (typeof BIAS_KINDS)[number];

/** Business-facing names for each bias. */
export const BIAS_LABELS: Record<BiasKind, string> = {
  status_quo: "Sticking with what they have",
  price_anchor: "Judging the price against what they pay now",
  loss_aversion: "Fear of losing something by switching",
  social_proof: "Wanting to see others use it first",
  new_vendor_distrust: "Distrust of a company they don't know",
  authority: "Waiting for someone else to decide",
};
/** One line on what each bias means for the business. */
const BIAS_MEANS: Record<BiasKind, string> = {
  status_quo: "They see no reason to change. Show what staying put is costing them.",
  price_anchor: "They compare the price with their current spend, not with what it earns back.",
  loss_aversion: "What they might lose weighs more than what they'd gain.",
  social_proof: "They want proof that businesses like theirs already use it.",
  new_vendor_distrust: "They worry you won't be around or can't be trusted with their data.",
  authority: "The person reacting isn't the one who signs off.",
};

/** What in a person's words shows each bias. */
const SHOWS: Record<BiasKind, RegExp> = {
  status_quo: /\b(works fine|isn'?t broken|ain'?t broke|what we (?:use|have)|current (?:system|tool|setup|provider|process)|happy with (?:what|our|the current)|stick with|used to (?:it|our)|no reason to change)\b/i,
  price_anchor: /\b(expensive|steep|pric(?:e|ey|ing)|costs?|afford|too much|pay now|budget|overpriced)\b|[$£€]\s?\d/i,
  loss_aversion: /\b(lose|losing|lost|risk|risky|disrupt\w*|downtime|what if it (?:fails|breaks)|miss(?:ed)? (?:calls|bookings|sales))\b/i,
  social_proof: /\b(other (?:clinics|businesses|companies|people|practices|shops|teams)|who else|references?|case stud\w*|reviews|see (?:\w+ ){0,3}using|proof (?:that )?others|anyone else)\b/i,
  new_vendor_distrust: /\b(never heard|unknown (?:company|vendor|brand)|new company|start-?up|gone in a year|track record|who are they|don'?t trust|can'?t trust)\b/i,
  authority: /\b(ask (?:my|our|the) (?:boss|partner|manager|director|owner|board|team)|(?:boss|partner|board|manager|director) (?:would|has to|needs to|decides|signs)|sign[- ]off|approval from)\b/i,
};
/** What in a proposed change answers each bias. */
const ANSWERS: Record<BiasKind, RegExp> = {
  status_quo: /\b(switch\w*|migrat\w*|alongside|keeps? (?:your|their)|works with|integrat\w*|cost of (?:doing nothing|waiting)|what staying)\b/i,
  price_anchor: /\b(pric\w*|cheaper|discount\w*|lower|first[- ]month|free|cost\w*|payback|pays for itself|per (?:month|day))\b|[$£€]\s?\d/i,
  loss_aversion: /\b(guarantee\w*|no downtime|refund|risk[- ]free|money[- ]back|done[- ]for[- ]you|cancel any ?time|pilot|no lock-?in)\b/i,
  social_proof: /\b(proof|(?:clinics|businesses|companies|customers|practices) like|others? (?:use|using)|case stud\w*|testimonial\w*|reviews?|already using|customer logos)\b/i,
  new_vendor_distrust: /\b(track record|founded|security|certif\w*|secure|years in|backed by|data protection|gdpr|hipaa)\b/i,
  authority: /\b(decision[- ]maker\w*|share with|one-?pager|business case|for (?:your|their) (?:boss|partner|board)|roi|sign[- ]off)\b/i,
};

/** A bias the group shows. share is 0 to 1 of everyone in the group. */
export type Leaning = { kind: BiasKind; label: string; means: string; n: number; of: number; share: number; example: { personaId: string; text: string } };
/**
 * Kinds of limit the research itself can have (thin evidence, one country, an agreeable group), each said plainly
 * with what we did about it.
 */
export const LIMIT_KINDS = ["no_discussion", "thin", "few_voices", "complaint_skew", "online_skew", "basic_reading", "one_country", "no_country", "agreeable", "narrow_spread", "one_voice"] as const;
/** A limit of the research itself, and what we did about it. */
export type Limit = { kind: (typeof LIMIT_KINDS)[number]; text: string; didWhat: string };
/** Calibration from earlier reruns: factor scales every chance (1 = estimates were right), runs = how many it rests on. */
export type Calibration = { factor: number; runs: number };
/** An estimate made before running. Percentages are whole numbers 0 to 100 of the positive share. */
export type Forecast = { metric: "positive_share"; now: number; expected: number; low: number; high: number; moves: string[]; basis: "estimate" | "calibrated" };
/**
 * One suggested change, ranked, with why, what it answers and an estimate of what it would do. An estimate, never a
 * promise.
 */
export type Improvement = {
  rank: number; change: string; why: string; lever: BusinessResult["recommendations"][number]["lever"] | null; proposal: string | null;
  /** The bias or objection it answers, in business words, or null when it doesn't answer anything people said. */
  answers: string | null;
  forecast: Forecast;
};
/** What the results page shows beyond the scores: biases, limits of the research, and up to three improvements. */
export type Insights = { leanings: Leaning[]; limits: Limit[]; improvements: Improvement[] };
/** What the insights are built from besides the result. */
export type InsightContext = { discussion: DiscussionSummary | null; calibration: Calibration | null };

type Person = BusinessResult["personaReactions"][number];
const POSITIVE: Stance[] = ["strong_yes", "yes"];
/** Chance a person changes their mind when a change answers what holds them back, by how firmly they said no. */
const BASE: Record<Stance, number> = { strong_yes: 0, yes: 0, neutral: 0.45, no: 0.25, strong_no: 0.1 };
const IMPACT: Record<"low" | "medium" | "high", number> = { high: 1, medium: 0.75, low: 0.5 };

const textsOf = (p: Person) => [p.quote, p.finalPosition, p.firstReaction, p.reasoning ?? "", ...p.objections];
const allText = (p: Person) => textsOf(p).join(" \n ");
const sentences = (s: string) => s.split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const pct = (x: number) => Math.round(x * 100);

/** The first sentence in a person's words that shows the bias. */
function exampleOf(p: Person, re: RegExp): string | null {
  for (const t of textsOf(p)) for (const s of sentences(t)) if (re.test(s)) return clip(s, 200);
  return null;
}

/** How the focus group leans, most common first. */
export function leaningsOf(people: Person[]): Leaning[] {
  const n = people.length || 1;
  const out: Leaning[] = [];
  for (const kind of BIAS_KINDS) {
    const showing = people.filter((p) => SHOWS[kind].test(allText(p)));
    if (!showing.length) continue;
    const first = showing[0];
    out.push({ kind, label: BIAS_LABELS[kind], means: BIAS_MEANS[kind], n: showing.length, of: people.length, share: showing.length / n,
      example: { personaId: first.personaId, text: exampleOf(first, SHOWS[kind]) ?? clip(first.quote, 200) } });
  }
  return out.sort((a, b) => b.n - a.n || BIAS_KINDS.indexOf(a.kind) - BIAS_KINDS.indexOf(b.kind));
}

const WORD = /[a-z][a-z'-]{4,}/g;
const STOP = new Set(["about", "their", "there", "these", "those", "would", "could", "should", "which", "while", "people", "change", "because", "really", "think", "what's"]);
const wordsOf = (s: string) => new Set((s.toLowerCase().match(WORD) ?? []).filter((w) => !STOP.has(w)));

/** The estimate for one change: who it should move and where the positive share should land. */
export function forecastFor(people: Person[], rec: { change: string; why: string; proposal?: string; expectedImpact: "low" | "medium" | "high" }, calibration: Calibration | null): Forecast & { answers: string | null } {
  const n = people.length;
  const positives = people.filter((p) => POSITIVE.includes(p.finalStance)).length;
  const now = n ? pct(positives / n) : 0;
  const recText = [rec.change, rec.why, rec.proposal ?? ""].join(" ");
  const kinds = BIAS_KINDS.filter((k) => ANSWERS[k].test(recText));
  const open = people.filter((p) => !POSITIVE.includes(p.finalStance));
  let movers = open.filter((p) => kinds.some((k) => SHOWS[k].test(allText(p))));
  let answers: string | null = null;
  if (movers.length) {
    const shown = kinds.filter((k) => movers.some((p) => SHOWS[k].test(allText(p))));
    answers = BIAS_LABELS[shown[0]];
  } else {
    // No bias it answers: does it answer an objection people raised in so many words?
    const w = wordsOf(recText);
    const hit = (o: string) => [...wordsOf(o)].some((x) => w.has(x));
    movers = open.filter((p) => p.objections.some(hit));
    answers = movers.length ? clip(movers[0].objections.find(hit)!, 120) : null;
  }
  const factor = calibration ? Math.max(0.2, Math.min(1.5, calibration.factor)) : 1;
  const chances = movers.map((p) => Math.min(0.95, BASE[p.finalStance] * IMPACT[rec.expectedImpact] * factor));
  const sum = chances.reduce((a, b) => a + b, 0);
  const variance = chances.reduce((a, c) => a + c * (1 - c), 0);
  const expected = n ? Math.min(100, pct((positives + sum) / n)) : 0;
  const half = n ? (1.96 * Math.sqrt(variance)) / n : 0;
  const low = Math.max(now, Math.min(expected, pct((positives + sum) / n - half)));
  const high = Math.min(100, Math.max(expected, pct((positives + sum) / n + half), now));
  return { metric: "positive_share", now, expected: Math.max(now, expected), low, high, moves: movers.map((p) => p.personaId),
    basis: calibration ? "calibrated" : "estimate", answers };
}

/** Where the research itself could be off, and what we did about each. */
export function limitsOf(d: DiscussionSummary | null): Limit[] {
  const out: Limit[] = [];
  if (!d || d.total === 0) {
    out.push({ kind: "no_discussion", text: "These people weren’t built from public discussion: we found none to listen to.", didWhat: "They’re written from your brief, your audience and your sales history instead." });
  } else {
    if (d.thin) out.push({ kind: "thin", text: `Only ${d.total} public ${d.total === 1 ? "post" : "posts"} were found, which is not much to go on.`, didWhat: "Treat these results as a first read and confirm with real customers." });
    if (d.voices.length <= 1) out.push({ kind: "few_voices", text: d.voices.length ? "The group rests on a single real voice." : "No clear groups of real voices emerged.", didWhat: "People were filled in from your brief and audience where voices were missing." });
    const complaints = d.voices.filter((v) => v.stance === "complaint").reduce((a, v) => a + v.share, 0);
    if (complaints > 0.5) out.push({ kind: "complaint_skew", text: `Online talk leans to complaints: ${pct(complaints)}% of what we read was unhappy.`, didWhat: "Each voice counts by its share, not by how loud it is. Read objections as the worst case." });
    if (d.places.some((p) => p.place === "forum" || p.place === "social" || p.place === "community")) out.push({ kind: "online_skew", text: "People who post online are more tech-savvy and more opinionated than most buyers.", didWhat: "We said so here. Quieter buyers may react more mildly." });
    if (d.basis === "basic") out.push({ kind: "basic_reading", text: "Posts were read with simple word rules, not AI.", didWhat: "Praise and complaints are tagged by keywords, which can miss sarcasm or context." });
    if (d.country) out.push({ kind: "one_country", text: `We listened in ${d.country} only.`, didWhat: "Results may not carry over to other countries. Run again with another market to compare." });
    else out.push({ kind: "no_country", text: "We couldn’t tell which country to listen in, so posts may come from anywhere.", didWhat: "Add a location to your audience to listen in your own market." });
  }
  out.push({ kind: "agreeable", text: "Simulated people tend to be more agreeable than real ones.", didWhat: "Read positive shares as a ceiling and test the winner with real customers." });
  return out;
}

/**
 * Limits read from the answers themselves (docs/industry/research/RULES.md): simulated respondents show too little
 * spread compared with real people, and in a group one loud voice can carry the rest. Both are said plainly so a single
 * number isn't read as more certain than it is.
 */
export function answerLimitsOf(r: BusinessResult): Limit[] {
  const out: Limit[] = [];
  const stances = new Set(r.personaReactions.map((p) => p.finalStance));
  if (r.personaReactions.length >= 4 && stances.size === 1) {
    out.push({ kind: "narrow_spread", text: "Everyone in the group ended up with the same answer, which real groups rarely do.", didWhat: "Run it again with a different group before you rely on it." });
  }
  const dominant = r.ideaTest?.challenge.dominantVoiceShare ?? null;
  if (dominant !== null && dominant > 0.5) {
    out.push({ kind: "one_voice", text: `One person did ${pct(dominant)}% of the talking in their group, so the discussion may follow them.`, didWhat: "The headline uses what people said on their own, before the group talked." });
  }
  return out;
}

/** Everything the "Biases to know about" and "Improvements to try" sections show. */
export function insightsFrom(r: BusinessResult, c: InsightContext): Insights {
  const people = r.personaReactions;
  const improvements = byImpact(r).slice(0, 3).map((x): Improvement => {
    const { answers, ...forecast } = forecastFor(people, x, c.calibration);
    return { rank: x.rank, change: x.change, why: x.why, lever: x.lever ?? null, proposal: x.proposal ?? null, answers, forecast };
  });
  return { leanings: leaningsOf(people), limits: [...answerLimitsOf(r), ...limitsOf(c.discussion)], improvements };
}
