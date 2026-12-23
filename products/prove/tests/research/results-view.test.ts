import { describe, it, expect, beforeAll } from "vitest";
import { mockResult } from "../../../../tests/helpers/mock-result";
import { businessView, validateResult, type BusinessResult, type ResearchResult } from "@/products/prove/research/types";
import * as V from "@/products/prove/research/results-view";
import * as T from "@/products/prove/research/outcome-target";

const TENANT = "11111111-1111-4111-8111-111111111111";

async function result(modelType: "buyer_panel" | "reaction" = "buyer_panel", inputs: { rounds?: number } = {}): Promise<ResearchResult> {
  return mockResult(TENANT, modelType, inputs.rounds ?? 2);
}

let r: ResearchResult, b: BusinessResult;
beforeAll(async () => { r = await result(); b = businessView(r); });

describe("the mock fills the results page additions, and they pass the contract", () => {
  it("every persona has a segment, a starting stance, reasoning and an interview", () => {
    for (const p of r.personaReactions) {
      expect(p.segment).toBeTruthy();
      expect(p.initialStance).toBeTruthy();
      expect(p.reasoning).toBeTruthy();
      expect(p.interview?.length).toBeGreaterThan(0);
    }
  });
  it("recommendations name a lever, and opinion shift has before and after", () => {
    expect(r.recommendations.every((x) => x.lever)).toBe(true);
    expect(r.opinionShift?.map((x) => x.label)).toEqual(["Before discussion", "After discussion"]);
  });
  it("the Reaction model sends a timeline across rounds", async () => {
    const s = await result("reaction", { rounds: 4 });
    expect(s.opinionShift?.length).toBe(5);
    expect(s.opinionShift?.map((x) => x.round)).toEqual([0, 1, 2, 3, 4]);
  });
  it("an older result without the additions is still valid", () => {
    const old = JSON.parse(JSON.stringify(r));
    delete old.opinionShift;
    for (const p of old.personaReactions) { delete p.segment; delete p.initialStance; delete p.reasoning; delete p.interview; }
    for (const x of old.recommendations) { delete x.lever; delete x.proposal; }
    expect(validateResult(old).ok).toBe(true);
    const bv = businessView(old);
    expect(V.opinionShift(bv)).toBeNull();
    expect(V.facets(bv).segments).toEqual([]);
  });
  it("rounds out of order are refused", () => {
    const bad = JSON.parse(JSON.stringify(r));
    bad.opinionShift = [...bad.opinionShift].reverse();
    expect(validateResult(bad).ok).toBe(false);
  });
});

describe("results page helpers", () => {
  it("scoreboard ranks best first", () => {
    const s = V.scoreboard(b);
    expect(s.map((x) => x.rank)).toEqual(s.map((_, i) => i + 1));
    expect(s.every((x, i) => i === 0 || x.score <= s[i - 1].score)).toBe(true);
  });
  it("filters keep only values the result has", () => {
    const seg = V.facets(b).segments[0];
    expect(V.parseFilters(b, { segment: seg, sentiment: "positive", objection: "<script>" })).toEqual({ segment: seg, sentiment: "positive", objection: undefined });
    expect(V.parseFilters(b, { segment: "Made up", sentiment: "angry" })).toEqual({ segment: undefined, sentiment: undefined, objection: undefined });
  });
  it("filtering by segment, sentiment and objection narrows the cards", () => {
    const seg = V.facets(b).segments[0];
    expect(V.filterPersonas(b, { segment: seg }).every((p) => p.segment === seg)).toBe(true);
    expect(V.filterPersonas(b, { sentiment: "negative" }).every((p) => ["no", "strong_no"].includes(p.finalStance))).toBe(true);
    const obj = b.personaReactions[0].objections[0];
    expect(V.filterPersonas(b, { objection: obj }).every((p) => p.objections.includes(obj))).toBe(true);
    expect(V.filterPersonas(b, {}).length).toBe(b.personaReactions.length);
  });
  it("counts how many of the panel raised each objection", () => {
    expect(V.raisedBy(0.25, b)).toEqual({ count: 5, of: 20 });
  });
  it("recommendations go by expected impact", () => {
    const xs = V.byImpact(b);
    const w = { high: 3, medium: 2, low: 1 };
    expect(xs.every((x, i) => i === 0 || w[x.expectedImpact] <= w[xs[i - 1].expectedImpact])).toBe(true);
  });
  it("opinion shift falls back to persona stances when the engine sent no rounds", () => {
    const nb = { ...b, opinionShift: undefined };
    const s = V.opinionShift(nb)!;
    expect(s.map((x) => x.label)).toEqual(["Before discussion", "After discussion"]);
    expect(s[0].total).toBe(b.personaReactions.length);
  });
  it("filter links keep other filters and drop empty ones", () => {
    expect(V.filterHref("/x", { sentiment: "positive" }, { segment: "A b" })).toBe("/x?segment=A+b&sentiment=positive");
    expect(V.filterHref("/x", { sentiment: "positive" }, { sentiment: undefined })).toBe("/x");
  });
});

describe("desired-outcome targets", () => {
  it("refuses targets that make no sense", () => {
    expect(T.TargetSchema.safeParse({ kind: "positive_share", percent: 0 }).success).toBe(false);
    expect(T.TargetSchema.safeParse({ kind: "option_beats", option: "A", rival: "A" }).success).toBe(false);
    expect(T.TargetSchema.safeParse({ kind: "option_score", minScore: 50, extra: 1 }).success).toBe(false);
  });
  it("describes each target in a sentence", () => {
    expect(T.describeTarget({ kind: "positive_share", percent: 60, segment: "Texas clinic owners" })).toBe("At least 60% say yes among Texas clinic owners");
    expect(T.describeTarget({ kind: "option_beats", option: "Our ad", rival: "Competitor ad" })).toContain("not click-through rate");
  });
  it("measures purchase intent within a segment", () => {
    const seg = "Texas clinic owners";
    const ps = b.personaReactions.filter((p) => p.segment === seg);
    const yes = ps.filter((p) => p.finalStance === "yes" || p.finalStance === "strong_yes").length;
    const m = T.measure({ kind: "positive_share", percent: 60, segment: "texas CLINIC owners" }, b);
    expect(m).toMatchObject({ ok: true, value: Math.round((yes / ps.length) * 100) });
  });
  it("a segment with nobody in it can't be measured", () => {
    expect(T.measurable({ kind: "positive_share", percent: 60, segment: "Nobody" }, b)).toMatch(/No simulated personas/);
  });
  it("option against rival, and option score", () => {
    const [a, c] = b.scores;
    const m = T.measure({ kind: "option_beats", option: a.label, rival: c.label }, b);
    expect(m).toMatchObject({ ok: true, met: a.score > c.score, value: Math.round(a.score - c.score) });
    expect(T.measure({ kind: "option_score", minScore: 1 }, b)).toMatchObject({ ok: true, met: true });
    expect(T.measurable({ kind: "option_score", option: "Missing", minScore: 1 }, b)).toBeTruthy();
  });
  it("backlash is not low while a serious objection is common", () => {
    const x = JSON.parse(JSON.stringify(b)) as BusinessResult;
    x.personaReactions.forEach((p) => (p.finalStance = "yes"));
    x.objections = [{ rank: 1, label: "Data", detail: "Where it goes", frequency: 0.5, severity: "high", evidenceIds: [] }];
    expect(T.measure({ kind: "backlash_low", maxNegativePercent: 10 }, x)).toMatchObject({ ok: true, met: false, value: 0 });
    x.objections[0].frequency = 0.1;
    expect(T.measure({ kind: "backlash_low", maxNegativePercent: 10 }, x)).toMatchObject({ ok: true, met: true });
  });
  it("proposes up to three new changes that pull a lever, never repeating one", () => {
    const first = T.proposeChanges(b, []);
    expect(first.length).toBe(3);
    const next = T.proposeChanges(b, first.map((c) => c.change));
    expect(next.every((c) => !first.some((f) => f.change === c.change))).toBe(true);
  });
  it("writes the change into the brief, and audience changes into the audience, within limits", () => {
    const long = { brief: "x".repeat(4000), audience: { description: "d".repeat(1000) } };
    const v = T.applyChange(long, { lever: "audience", change: "c", proposal: "Clinics with two sites" });
    expect(v.brief.length).toBeLessThanOrEqual(4000);
    expect(v.brief).toContain("Change to test (audience): Clinics with two sites");
    expect(v.audience.description.length).toBeLessThanOrEqual(1000);
    expect(T.applyChange({ brief: "short brief here ok", audience: { description: "same" } }, { lever: "price", change: "c", proposal: "$79" }).audience.description).toBe("same");
  });
  it("stops when reached, when progress flattens, or at the round limit", () => {
    expect(T.stopReason([40, 55], true, 1, 3)).toBe("reached");
    expect(T.stopReason([40, 41, 42], false, 2, 5)).toBe("flattened");
    expect(T.stopReason([40, 50, 51], false, 2, 5)).toBeNull();
    expect(T.stopReason([40, 50, 60], false, 2, 2)).toBe("limit");
    expect(T.stopReason([40], false, 0, 3)).toBeNull();
  });
  it("summarises what worked and what didn't", () => {
    const s = T.summarise([
      { lever: "price", change: "Cut price", delta: 8 }, { lever: "message", change: "New headline", delta: -2 },
      { lever: "price", change: "Annual discount", delta: 2 }, { lever: "offer", change: "Trial", delta: null },
    ]);
    expect(s.worked.map((x) => x.change)).toEqual(["Cut price", "Annual discount"]);
    expect(s.didnt.map((x) => x.change)).toEqual(["New headline"]);
    expect(s.levers[0]).toEqual({ lever: "price", average: 5, tries: 2 });
  });
});

/**
 * A method statement on every result (ICC/ESOMAR code Art. 4; docs/industry/research/RULES.md): buyers of research
 * complain most about black-box methods, so each result says it was simulated, how many people, how many rounds, what
 * sources it rests on, and that no accuracy figure is claimed until it's compared with real results. Engine and model
 * names are never part of it (businesses never see a provider name).
 */
describe("method statement", () => {
  it("says it was simulated, the size, rounds and sources, and claims no accuracy", () => {
    const lines = V.methodStatement(b);
    const all = lines.join(" ");
    expect(lines[0]).toMatch(/^Simulated research/);
    expect(all).toContain(`${b.runMetadata.personaCount} simulated people`);
    expect(all).toMatch(new RegExp(`${b.runMetadata.rounds} rounds? of discussion`));
    expect(all).toMatch(/source/);
    expect(all).toMatch(/no accuracy figure/i);
    expect(all).not.toMatch(/concordia|tinytroupe|mirofish|agentsociety|gpt|claude|openai|anthropic/i);
  });
  it("says the headline uses answers given alone when the result has the before-and-after read", () => {
    const idea = { ...b, ideaTest: { challenge: { demandBefore: 0.5, demandAfter: 0.4, changedMind: 0.1, dominantVoiceShare: 0.3 } } } as unknown as BusinessResult;
    expect(V.methodStatement(idea).join(" ")).toMatch(/on their own first/);
  });
});
