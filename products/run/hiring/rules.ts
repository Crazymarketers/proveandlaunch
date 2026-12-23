/**
 * The hiring rules engine (Hiring pack H2). Pure and deterministic: the same template and facts always give the same
 * answer, so a business can read the rules (describeRules) and trust that is all that happens. It never rejects
 * anyone. Its strongest answer is "recommend_reject", and products/run/hiring only rejects when a person approves with a
 * reason (blueprint section 18; Take2 plan: "No candidate is rejected without a person approving it").
 */
import type { CredentialKind, CredentialStatus, KnockoutRule, Spec } from "./spec";

/** A credential the checker found, as the rules see it. */
export type CredentialFact = { kind: CredentialKind; status: CredentialStatus; state?: string | null; expiresOn?: string | null };
/** Everything the rules look at: structured answers, per-question scores (0–5) and credential checks. */
export type Facts = { answers: Record<string, unknown>; scores: Record<string, number>; credentials: CredentialFact[] };
/** One knockout's result. `passed` is null when the answer is missing. */
export type KnockoutResult = { id: string; label: string; passed: boolean | null; reason: string };
/**
 * review: meets every rule and the threshold, a person advances it. borderline: a person decides. recommend_reject: a
 * rule failed or the score is low, a person confirms. incomplete: something is missing, nothing is decided.
 */
export type Outcome = "review" | "borderline" | "recommend_reject" | "incomplete";
/** The engine's answer, with every reason in plain words. */
export type Evaluation = { outcome: Outcome; score: number | null; knockouts: KnockoutResult[]; reasons: string[]; needsHuman: boolean };

/** The 0–100 score from 0–5 answers and the rubric weights (one decimal), or null while any question has no score. */
export function weightedScore(spec: Spec, scores: Record<string, number>): number | null {
  let total = 0;
  for (const q of spec.questions) {
    const s = scores[q.id];
    if (typeof s !== "number" || !Number.isFinite(s)) return null;
    total += (q.weight * Math.min(5, Math.max(0, s))) / 5;
  }
  return Math.round(total * 10) / 10;
}

function checkKnockout(k: KnockoutRule, answer: unknown): boolean {
  switch (k.op) {
    case "is_true": return answer === true;
    case "equals": return answer === k.value;
    case "in": return typeof answer === "string" && (k.value as string[]).includes(answer);
    case "gte": return typeof answer === "number" && answer >= (k.value as number);
    case "lte": return typeof answer === "number" && answer <= (k.value as number);
  }
}

/** Applies a template to one candidate's facts. `today` is YYYY-MM-DD (passed in so results are reproducible). */
export function evaluate(spec: Spec, facts: Facts, today: string): Evaluation {
  const reasons: string[] = [];
  let hardFail = false, missing = false, toPerson = false;

  const knockouts = spec.knockouts.map((k): KnockoutResult => {
    const a = facts.answers[k.field];
    if (a === undefined || a === null || a === "") { missing = true; return { id: k.id, label: k.label, passed: null, reason: `No answer yet: ${k.label}` }; }
    const passed = checkKnockout(k, a);
    if (!passed) { hardFail = true; reasons.push(`Doesn't meet: ${k.label}`); }
    return { id: k.id, label: k.label, passed, reason: passed ? `Meets: ${k.label}` : `Doesn't meet: ${k.label}` };
  });

  for (const need of spec.requiredCredentials) {
    const found = facts.credentials.filter((c) => c.kind === need.kind && (!need.state || !c.state || c.state === need.state));
    const best = found.find((c) => c.status === "verified" || c.status === "clear") ?? found[0];
    if (!best || best.status === "demo" || best.status === "error") { missing = true; reasons.push(`Not checked yet: ${need.label}`); continue; }
    if (best.status === "excluded") { hardFail = true; reasons.push(`On a federal exclusion list: ${need.label}`); continue; }
    if (best.status === "possible_match") { toPerson = true; reasons.push(`Possible match on a federal exclusion list: a person must check it`); continue; }
    if (best.status === "not_found") { toPerson = true; reasons.push(`Couldn't find it: ${need.label}. A person should check the details`); continue; }
    const expired = best.status === "expired" || (!!best.expiresOn && best.expiresOn < today);
    if (expired) { hardFail = true; reasons.push(`Expired: ${need.label}`); continue; }
  }

  const score = weightedScore(spec, facts.scores);
  if (score === null) missing = true;
  const { advance, borderlineBand } = spec.thresholds;

  let outcome: Outcome;
  if (hardFail) outcome = "recommend_reject";
  else if (missing) outcome = "incomplete";
  else if (toPerson || (score! < advance && score! >= advance - borderlineBand)) {
    outcome = "borderline";
    if (score! < advance) reasons.push(`Score ${score} is just under ${advance}: a person decides`);
  } else if (score! >= advance) { outcome = "review"; reasons.push(`Score ${score} meets ${advance} and every rule`); }
  else { outcome = "recommend_reject"; reasons.push(`Score ${score} is below ${advance - borderlineBand}`); }

  return { outcome, score, knockouts, reasons, needsHuman: outcome !== "incomplete" };
}

const OP_WORDS: Record<KnockoutRule["op"], (v: unknown) => string> = {
  is_true: () => "the answer must be yes",
  equals: (v) => `the answer must be ${String(v)}`,
  in: (v) => `the answer must be one of ${(v as string[]).join(", ")}`,
  gte: (v) => `at least ${String(v)}`,
  lte: (v) => `at most ${String(v)}`,
};

/** Every rule of a template as one plain sentence, in the order they are applied: what the business approves. */
export function describeRules(spec: Spec): string[] {
  const { advance, borderlineBand } = spec.thresholds;
  return [
    ...spec.knockouts.map((k) => `Must have: ${k.label} (${OP_WORDS[k.op](k.value)}).`),
    ...spec.requiredCredentials.map((c) => `Checked: ${c.label}${c.state ? ` in ${c.state}` : ""}, active and not expired.`),
    `A score of ${advance} or more out of 100, with every rule met, goes to a person to advance.`,
    `Scores from ${advance - borderlineBand} to just under ${advance}, and anything unclear, go to a person to decide. Nobody is rejected without a person approving it.`,
  ];
}
