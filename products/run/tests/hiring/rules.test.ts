import { describe, it, expect } from "vitest";
import { evaluate, describeRules, weightedScore, type Facts } from "@/products/run/hiring/rules";
import { TemplateSpec, type Spec } from "@/products/run/hiring/spec";
import { SEED_TEMPLATES, seedSpec } from "@/products/run/hiring/seeds";

/**
 * The rules engine (Hiring pack H2): knockouts and thresholds are plain data checked by code the business can read,
 * never hidden in a prompt. It only ever recommends: a rejection always needs a person (products/run/hiring decideApplication).
 */

const rn = (): Spec => seedSpec("registered_nurse");
const ALL5 = (s: Spec) => Object.fromEntries(s.questions.map((q) => [q.id, 5]));
const clean = (s: Spec, over: Partial<Facts> = {}): Facts => ({
  answers: { license_state: "CA", license_active: true, nrp_certified: true, years_ld: 3, night_shift: true },
  scores: ALL5(s),
  credentials: [{ kind: "nursing_license", status: "verified", state: "CA", expiresOn: "2028-01-01" }, { kind: "exclusion", status: "clear" }],
  ...over,
});
const TODAY = "2026-12-08";

describe("seed templates", () => {
  it("ships the four roles from the plan, and every one passes the template schema", () => {
    expect(Object.keys(SEED_TEMPLATES).sort()).toEqual(["dental_assistant", "hvac_technician", "registered_nurse", "sales_closer"]);
    for (const key of Object.keys(SEED_TEMPLATES)) expect(TemplateSpec.safeParse(seedSpec(key as never)).success).toBe(true);
  });

  it("never asks about protected characteristics (age, race, religion, pregnancy, disability, nationality and the like)", () => {
    const banned = /\b(age|born|birth|race|ethnic|religio|church|pregnan|children|married|marital|disabilit|national origin|citizenship|nationality|gender|sex|sexual|veteran)\b/i;
    for (const key of Object.keys(SEED_TEMPLATES)) {
      const s = seedSpec(key as never);
      for (const q of s.questions) for (const t of [q.text, ...q.followUps]) expect(t).not.toMatch(banned);
      for (const k of s.knockouts) expect(k.label).not.toMatch(banned);
    }
  });

  it("refuses a template that knocks out on a protected characteristic", () => {
    const s = rn();
    const bad = { ...s, knockouts: [...s.knockouts, { id: "x", label: "Under 40", field: "age", op: "lte", value: 40 }] };
    expect(TemplateSpec.safeParse(bad).success).toBe(false);
  });

  it("refuses rubric weights that don't add up to 100", () => {
    const s = rn();
    const bad = { ...s, questions: s.questions.map((q, i) => (i === 0 ? { ...q, weight: q.weight + 7 } : q)) };
    expect(TemplateSpec.safeParse(bad).success).toBe(false);
  });
});

describe("weighted score", () => {
  it("turns 0–5 answers into 0–100 by the rubric weights", () => {
    const s = rn();
    expect(weightedScore(s, ALL5(s))).toBe(100);
    expect(weightedScore(s, Object.fromEntries(s.questions.map((q) => [q.id, 0])))).toBe(0);
    expect(weightedScore(s, Object.fromEntries(s.questions.map((q) => [q.id, 4])))).toBe(80);
  });
  it("is null until every question has a score", () => {
    const s = rn();
    const partial = ALL5(s); delete partial[s.questions[0].id];
    expect(weightedScore(s, partial)).toBeNull();
  });
});

describe("evaluate", () => {
  it("sends a clean, high-scoring candidate to a person for review (never straight to hired)", () => {
    const s = rn();
    const r = evaluate(s, clean(s), TODAY);
    expect(r.outcome).toBe("review");
    expect(r.score).toBe(100);
    expect(r.knockouts.every((k) => k.passed)).toBe(true);
  });

  it("a failed knockout recommends rejection with the reason in plain words, and is still only a recommendation", () => {
    const s = rn();
    const r = evaluate(s, clean(s, { answers: { ...clean(s).answers, night_shift: false } }), TODAY);
    expect(r.outcome).toBe("recommend_reject");
    expect(r.reasons.join(" ")).toMatch(/night/i);
    expect(r.needsHuman).toBe(true);
  });

  it("a score just under the threshold, inside the borderline band, goes to a person, not to rejection", () => {
    const s = { ...rn(), thresholds: { advance: 80, borderlineBand: 5 } };
    const scores = Object.fromEntries(s.questions.map((q) => [q.id, 3.9]));  // 78
    const r = evaluate(s, clean(s, { scores }), TODAY);
    expect(r.score).toBe(78);
    expect(r.outcome).toBe("borderline");
    expect(r.needsHuman).toBe(true);
  });

  it("a score well under the band recommends rejection", () => {
    const s = rn();
    const r = evaluate(s, clean(s, { scores: Object.fromEntries(s.questions.map((q) => [q.id, 2])) }), TODAY);
    expect(r.outcome).toBe("recommend_reject");
  });

  it("a missing answer or score is incomplete, never a rejection", () => {
    const s = rn();
    const rest: Record<string, unknown> = { ...clean(s).answers };
    delete rest.night_shift;
    expect(evaluate(s, clean(s, { answers: rest }), TODAY).outcome).toBe("incomplete");
    expect(evaluate(s, clean(s, { scores: {} }), TODAY).outcome).toBe("incomplete");
  });

  it("a required credential that is expired, missing or only a demo check doesn't pass", () => {
    const s = rn();
    const expired = evaluate(s, clean(s, { credentials: [{ kind: "nursing_license", status: "verified", state: "CA", expiresOn: "2026-01-01" }, { kind: "exclusion", status: "clear" }] }), TODAY);
    expect(expired.outcome).toBe("recommend_reject");
    expect(expired.reasons.join(" ")).toMatch(/expired/i);
    const missing = evaluate(s, clean(s, { credentials: [{ kind: "exclusion", status: "clear" }] }), TODAY);
    expect(missing.outcome).toBe("incomplete");
    const demo = evaluate(s, clean(s, { credentials: [{ kind: "nursing_license", status: "demo", state: "CA" }, { kind: "exclusion", status: "clear" }] }), TODAY);
    expect(demo.outcome).toBe("incomplete");
  });

  it("a possible match on an exclusion list always goes to a person, never an automatic rejection", () => {
    const s = rn();
    const r = evaluate(s, clean(s, { credentials: [{ kind: "nursing_license", status: "verified", state: "CA", expiresOn: "2028-01-01" }, { kind: "exclusion", status: "possible_match" }] }), TODAY);
    expect(r.outcome).toBe("borderline");
    expect(r.reasons.join(" ")).toMatch(/exclusion/i);
  });

  it("is deterministic: the same facts always give the same answer", () => {
    const s = rn();
    expect(evaluate(s, clean(s), TODAY)).toEqual(evaluate(s, clean(s), TODAY));
  });
});

describe("describeRules", () => {
  it("writes every knockout, credential and threshold as a sentence the business can read and approve", () => {
    const s = rn();
    const lines = describeRules(s);
    expect(lines.length).toBe(s.knockouts.length + s.requiredCredentials.length + 2);
    expect(lines.join("\n")).toMatch(/night/i);
    expect(lines.join("\n")).toMatch(/80/);
    expect(lines.join("\n")).toMatch(/person/i);
  });
});
