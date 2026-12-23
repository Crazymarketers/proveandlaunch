/**
 * Pure helpers that turn one standard result into what the results page shows. No database, no engine: the same
 * layout for all four research models, so nothing here looks at which model ran.
 */
import { STANCE_VALUES, type BusinessResult, type Stance } from "./types";

/** A reaction's overall tone. */
export type Sentiment = "positive" | "neutral" | "negative";
/** Sentiments in display order. */
export const SENTIMENTS: readonly Sentiment[] = ["positive", "neutral", "negative"];
/** The sentiment of each stance. */
export const SENTIMENT_OF: Record<Stance, Sentiment> = { strong_yes: "positive", yes: "positive", neutral: "neutral", no: "negative", strong_no: "negative" };
/** How each stance is shown. */
export const STANCE_LABELS: Record<Stance, string> = { strong_yes: "Strong yes", yes: "Yes", neutral: "Unsure", no: "No", strong_no: "Strong no" };
/** How each sentiment is shown. */
export const SENTIMENT_LABELS: Record<Sentiment, string> = { positive: "Positive", neutral: "Unsure", negative: "Negative" };

/** The results page's persona filters. */
export type Filters = { segment?: string; sentiment?: Sentiment; objection?: string };
type Persona = BusinessResult["personaReactions"][number];

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** What filters a result offers: only values that occur in it. */
export function facets(r: BusinessResult) {
  const segments = [...new Set(r.personaReactions.map((p) => p.segment).filter((s): s is string => !!s))];
  const objections = [...new Set([...r.objections.map((o) => o.label), ...r.personaReactions.flatMap((p) => p.objections)])];
  return { segments, objections };
}

/** Reads filters from the query string, keeping only values this result has, so a made-up value can't do anything. */
export function parseFilters(r: BusinessResult, sp: Record<string, string | string[] | undefined>): Filters {
  const f = facets(r);
  const segment = one(sp.segment), sentiment = one(sp.sentiment), objection = one(sp.objection);
  return {
    segment: segment && f.segments.includes(segment) ? segment : undefined,
    sentiment: sentiment && (SENTIMENTS as string[]).includes(sentiment) ? (sentiment as Sentiment) : undefined,
    objection: objection && f.objections.includes(objection) ? objection : undefined,
  };
}

/** Persona reactions that pass the filters. */
export function filterPersonas(r: BusinessResult, f: Filters): Persona[] {
  return r.personaReactions.filter((p) =>
    (!f.segment || p.segment === f.segment) &&
    (!f.sentiment || SENTIMENT_OF[p.finalStance] === f.sentiment) &&
    (!f.objection || p.objections.includes(f.objection)));
}

/** Options (or segments) best first, numbered. */
export function scoreboard(r: BusinessResult) {
  return [...r.scores].sort((a, b) => b.score - a.score).map((s, i) => ({ ...s, rank: i + 1 }));
}

/** How many of the panel raised each objection or theme. Frequency is a share of the whole panel. */
export function raisedBy(frequency: number, r: BusinessResult) {
  const of = r.runMetadata.personaCount;
  return { count: Math.round(frequency * of), of };
}

const IMPACT = { high: 3, medium: 2, low: 1 } as const;
/** Recommendations by expected impact, keeping the engine's own order within the same impact. */
export function byImpact(r: BusinessResult) {
  return [...r.recommendations].sort((a, b) => IMPACT[b.expectedImpact] - IMPACT[a.expectedImpact] || a.rank - b.rank);
}

/** How stances were spread in one discussion round. */
export type ShiftRound = { round: number; label: string; counts: Record<Stance, number>; total: number };
const zero = (): Record<Stance, number> => ({ strong_yes: 0, yes: 0, neutral: 0, no: 0, strong_no: 0 });
const total = (c: Record<Stance, number>) => STANCE_VALUES.reduce((n, s) => n + c[s], 0);

/**
 * How opinion moved, first round first. Uses the engine's own rounds when it sent them; otherwise works out "before"
 * and "after" from each persona's initial and final stance. Null when neither is available (an older result).
 */
export function opinionShift(r: BusinessResult): ShiftRound[] | null {
  if (r.opinionShift?.length) return r.opinionShift.map((x) => ({ ...x, counts: { ...zero(), ...x.counts }, total: total({ ...zero(), ...x.counts }) }));
  const ps = r.personaReactions.filter((p) => p.initialStance);
  if (!ps.length) return null;
  const before = zero(), after = zero();
  for (const p of ps) { before[p.initialStance!]++; after[p.finalStance]++; }
  return [{ round: 0, label: "Before discussion", counts: before, total: ps.length }, { round: 1, label: "After discussion", counts: after, total: ps.length }];
}

/** Share saying yes or strong yes in a round, as a whole percent. */
export const positivePercent = (x: ShiftRound) => (x.total ? Math.round(((x.counts.strong_yes + x.counts.yes) / x.total) * 100) : 0);

/** The URL of the results page with one filter changed (others kept). */
export function filterHref(base: string, f: Filters, change: Partial<Record<keyof Filters, string | undefined>>): string {
  const next = { ...f, ...change };
  const qs = new URLSearchParams();
  for (const k of ["segment", "sentiment", "objection"] as const) if (next[k]) qs.set(k, next[k]!);
  const s = qs.toString();
  return s ? `${base}?${s}` : base;
}

const SOURCE_WORDS: Record<BusinessResult["evidence"][number]["kind"], [string, string]> = {
  web: ["web page", "web pages"], document: ["document", "documents"], dataset: ["dataset", "datasets"], business_data: ["record of your own", "records of your own"], simulation: ["", ""],
};
/**
 * How the research was done, in plain words, for the results page and every export. Research codes (ICC/ESOMAR Art. 4)
 * ask that a buyer can see the method, and "black box" is the top complaint about AI research
 * (docs/industry/research/RULES.md). Never names an engine or model: businesses don't see provider names.
 */
export function methodStatement(r: BusinessResult): string[] {
  const m = r.runMetadata;
  const lines = ["Simulated research: these are AI-simulated people, not real customers."];
  lines.push(`${m.personaCount} simulated people took part, with ${m.rounds} round${m.rounds === 1 ? "" : "s"} of discussion.`);
  lines.push(r.ideaTest
    ? "Each person answered on their own first, and the headline uses those answers. Then the group talked it over and a critic challenged the leading view; how much that moved people is shown separately."
    : "Each person reacted on their own first, then the group talked it over and a critic challenged the leading view.");
  const counts = new Map<string, number>();
  for (const e of r.evidence) if (e.kind !== "simulation") counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
  const parts = [...counts].map(([k, n]) => `${n} ${SOURCE_WORDS[k as keyof typeof SOURCE_WORDS][n === 1 ? 0 : 1]}`);
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  lines.push(total ? `The people were built from ${parts.join(", ")} (${total} source${total === 1 ? "" : "s"}, listed under Evidence).` : "No outside sources were found, so the people were built from your brief and audience only.");
  lines.push("No accuracy figure is claimed: compare with what really happens in Learning before relying on it.");
  return lines;
}
