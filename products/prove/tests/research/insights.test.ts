import { describe, it, expect, beforeAll } from "vitest";
import { mockResult } from "../../../../tests/helpers/mock-result";
import { businessView, type BusinessResult } from "@/products/prove/research/types";
import { insightsFrom, forecastFor, BIAS_LABELS, type InsightContext } from "@/products/prove/research/insights";
import type { DiscussionSummary } from "@/products/prove/research/discussions";

/**
 * Biases and improvements (2026-12-10, step 4): the results page names how the focus group leans (biases spotted in
 * the simulated people's own words, with the share showing each and one example), where the research itself could be
 * off, and up to three improvements, each with an estimated outcome: the positive share now, about where it should
 * land, a likely range, and the people it should move. All pure: same result in, same estimate out.
 */

const TENANT = "11111111-1111-4111-8111-111111111111";
type P = BusinessResult["personaReactions"][number];
const person = (id: string, finalStance: P["finalStance"], words: string, objections: string[] = []): P => ({
  personaId: id, summary: `Persona ${id}`, firstReaction: words, finalStance, finalPosition: words, quote: words, objections, segment: "Practice owner", reasoning: words,
});

let base: BusinessResult;
beforeAll(async () => { base = businessView(await mockResult(TENANT, "buyer_panel", 2)); });

function withPeople(people: P[], recs?: BusinessResult["recommendations"]): BusinessResult {
  return { ...base, personaReactions: people, recommendations: recs ?? base.recommendations };
}
const PEOPLE = [
  person("P1", "yes", "Looks good, I would try it."),
  person("P2", "strong_yes", "We need this now."),
  person("P3", "no", "Our current system works fine, why change what isn't broken?", ["Happy with what we use today"]),
  person("P4", "neutral", "$99 a month feels steep compared with what we pay now.", ["Price feels high"]),
  person("P5", "strong_no", "I'd need to see other clinics using it first. Who else uses it?", ["No proof others use it"]),
  person("P6", "no", "Too expensive for a small practice, and I'd have to ask my partner.", ["Price feels high"]),
  person("P7", "neutral", "Never heard of this company, could be gone in a year.", ["Unknown vendor"]),
  person("P8", "no", "Switching would disrupt the front desk and we might lose bookings.", ["Worried switching will disrupt"]),
];
const RECS: BusinessResult["recommendations"] = [
  { rank: 1, change: "Lead with a lower first-month price", why: "Price is the most common objection", expectedImpact: "high", lever: "price", proposal: "£49 for the first month", evidenceIds: [], basis: "simulated_opinion" },
  { rank: 2, change: "Show three clinics like theirs already using it", why: "People want proof others use it", expectedImpact: "medium", lever: "message", evidenceIds: [], basis: "simulated_opinion" },
  { rank: 3, change: "Offer a done-for-you switch with no downtime", why: "Fear of disruption when switching", expectedImpact: "medium", lever: "offer", evidenceIds: [], basis: "simulated_opinion" },
  { rank: 4, change: "Change the colour of the logo", why: "Brand refresh", expectedImpact: "low", lever: "message", evidenceIds: [], basis: "simulated_opinion" },
];
const HEARD: DiscussionSummary = {
  country: "United Kingdom", language: "en", total: 24, places: [{ place: "forum", count: 14 }, { place: "community", count: 10 }], platforms: 2, failed: 0, basis: "basic", thin: false,
  voices: [
    { label: "Unhappy about price", share: 0.5, stance: "complaint", themes: ["price"], praises: [], criticises: ["price"], roles: [], places: ["forum"], sample: [0, 1] },
    { label: "Unhappy about support", share: 0.25, stance: "complaint", themes: ["support"], praises: [], criticises: ["support"], roles: [], places: ["community"], sample: [2] },
  ],
  personaVoices: {},
};
const ctx = (over: Partial<InsightContext> = {}): InsightContext => ({ discussion: HEARD, calibration: null, ...over });

describe("how the focus group leans", () => {
  it("spots buyer biases in the people's own words, with the share showing each and one example", () => {
    const i = insightsFrom(withPeople(PEOPLE, RECS), ctx());
    const kinds = Object.fromEntries(i.leanings.map((l) => [l.kind, l]));
    expect(kinds.status_quo.n).toBeGreaterThanOrEqual(1);
    expect(kinds.price_anchor.n).toBe(2);
    expect(kinds.price_anchor.share).toBeCloseTo(2 / 8);
    expect(kinds.social_proof.example.personaId).toBe("P5");
    expect(kinds.new_vendor_distrust.n).toBe(1);
    expect(kinds.authority.n).toBe(1);
    expect(kinds.loss_aversion.example.text).toMatch(/lose bookings/);
    expect(i.leanings.map((l) => l.share)).toEqual([...i.leanings.map((l) => l.share)].sort((a, b) => b - a));
    for (const l of i.leanings) expect(l.label).toBe(BIAS_LABELS[l.kind]);
  });

  it("names nothing it can't point to", () => {
    const i = insightsFrom(withPeople([person("A", "yes", "Great."), person("B", "yes", "Good.")], RECS), ctx());
    expect(i.leanings).toEqual([]);
  });
});

describe("where the research could be off", () => {
  it("says when online talk leans to complaints, and what we did about it", () => {
    const i = insightsFrom(withPeople(PEOPLE, RECS), ctx());
    const l = i.limits.find((x) => x.kind === "complaint_skew")!;
    expect(l.text).toMatch(/75%/);
    expect(l.didWhat).toBeTruthy();
  });
  it("says when there was nothing to listen to, or reading was basic, or it was one country", () => {
    const none = insightsFrom(withPeople(PEOPLE, RECS), ctx({ discussion: null })).limits.map((l) => l.kind);
    expect(none).toContain("no_discussion");
    const kinds = insightsFrom(withPeople(PEOPLE, RECS), ctx()).limits.map((l) => l.kind);
    expect(kinds).toEqual(expect.arrayContaining(["basic_reading", "one_country", "agreeable"]));
    const thin = insightsFrom(withPeople(PEOPLE, RECS), ctx({ discussion: { ...HEARD, total: 4, thin: true, voices: [HEARD.voices[0]] } })).limits.map((l) => l.kind);
    expect(thin).toEqual(expect.arrayContaining(["thin", "few_voices"]));
  });
  it("says when everyone answered alike, and when one voice led the group (docs/industry/research/RULES.md)", () => {
    const alike = [1, 2, 3, 4, 5, 6].map((n) => person(`P${n}`, "yes", "Looks good, I would try it."));
    expect(insightsFrom(withPeople(alike, RECS), ctx()).limits.map((l) => l.kind)).toContain("narrow_spread");
    expect(insightsFrom(withPeople(PEOPLE, RECS), ctx()).limits.map((l) => l.kind)).not.toContain("narrow_spread");
    const idea = (share: number | null) => ({ ...withPeople(PEOPLE, RECS), ideaTest: { challenge: { demandBefore: 0.5, demandAfter: 0.4, changedMind: 0.1, dominantVoiceShare: share } } }) as unknown as BusinessResult;
    expect(insightsFrom(idea(0.62), ctx()).limits.map((l) => l.kind)).toContain("one_voice");
    expect(insightsFrom(idea(0.3), ctx()).limits.map((l) => l.kind)).not.toContain("one_voice");
    expect(insightsFrom(idea(null), ctx()).limits.map((l) => l.kind)).not.toContain("one_voice");
  });
  it("always reminds that simulated people are more agreeable than real ones", () => {
    expect(insightsFrom(withPeople(PEOPLE, RECS), ctx()).limits.some((l) => l.kind === "agreeable")).toBe(true);
  });
});

describe("up to three improvements, each with an estimate", () => {
  it("takes the three with the most expected impact and ties each to what it answers", () => {
    const i = insightsFrom(withPeople(PEOPLE, RECS), ctx());
    expect(i.improvements).toHaveLength(3);
    expect(i.improvements.map((x) => x.change)).not.toContain("Change the colour of the logo");
    const price = i.improvements.find((x) => x.lever === "price")!;
    expect(price.answers).toBe(BIAS_LABELS.price_anchor);
    expect(price.forecast.moves.sort()).toEqual(["P4", "P6"]);
    expect(i.improvements.find((x) => /clinics like theirs/.test(x.change))!.forecast.moves).toEqual(["P5"]);
  });

  it("estimates the positive share now, where it should land and a likely range", () => {
    const i = insightsFrom(withPeople(PEOPLE, RECS), ctx());
    const f = i.improvements.find((x) => x.lever === "price")!.forecast;
    expect(f.now).toBe(25);
    expect(f.expected).toBeGreaterThan(f.now);
    expect(f.low).toBeGreaterThanOrEqual(f.now);
    expect(f.low).toBeLessThanOrEqual(f.expected);
    expect(f.high).toBeGreaterThanOrEqual(f.expected);
    expect(f.high).toBeLessThanOrEqual(100);
    expect(f.basis).toBe("estimate");
  });

  it("a change nobody objected about moves nobody, and says so", () => {
    const f = forecastFor(PEOPLE, { change: "Change the colour of the logo", why: "Brand refresh", expectedImpact: "low" }, null);
    expect(f.moves).toEqual([]);
    expect(f.expected).toBe(f.now);
    expect(f.low).toBe(f.now);
    expect(f.high).toBe(f.now);
  });

  it("past reruns adjust the estimate: one that over-promised is pulled back", () => {
    const rec = RECS[0];
    const plain = forecastFor(PEOPLE, rec, null);
    const humbled = forecastFor(PEOPLE, rec, { factor: 0.5, runs: 4 });
    expect(humbled.expected).toBeLessThan(plain.expected);
    expect(humbled.basis).toBe("calibrated");
  });

  it("is the same every time for the same result", () => {
    const a = insightsFrom(withPeople(PEOPLE, RECS), ctx()), b = insightsFrom(withPeople(PEOPLE, RECS), ctx());
    expect(a).toEqual(b);
  });
});

describe("the Biases and Improvements sections", () => {
  it("show each bias with its share and example, each limit with what we did, and each estimate with its range", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { createElement } = await import("react");
    const { Biases, Improvements } = await import("@/app/marketing/experiments/[experimentId]/results/Sections");
    const i = insightsFrom(withPeople(PEOPLE, RECS), ctx());
    const html = renderToStaticMarkup(createElement("div", null, createElement(Biases, { i }), createElement(Improvements, { i })));
    expect(html).toContain(">Biases to know about<");
    expect(html).toContain(">How your focus group leans<");
    expect(html).toContain(">Where this research could be off<");
    expect(html).toContain("2 of 8");
    expect(html).toContain(">Improvements to try<");
    expect(html).toMatch(/Positive now <b class="num">25%<\/b>/);
    expect(html).toMatch(/Likely \d+–\d+%/);
    expect(html).toContain("Try: £49 for the first month");
    expect(html.toLowerCase()).not.toMatch(/reddit|youtube|bluesky|hacker news/);
    const fs = await import("node:fs");
    fs.mkdirSync("/tmp/visual", { recursive: true });
    fs.writeFileSync("/tmp/visual/insights.html", html);
  });
  it("say plainly when no bias showed up", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { createElement } = await import("react");
    const { Biases } = await import("@/app/marketing/experiments/[experimentId]/results/Sections");
    const html = renderToStaticMarkup(createElement(Biases, { i: insightsFrom(withPeople([person("A", "yes", "Great.")], RECS), ctx()) }));
    expect(html).toContain("No clear buyer biases showed up");
  });
});
