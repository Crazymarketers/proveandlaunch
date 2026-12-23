import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { mockEngine } from "@/products/prove/research/adapters/mock";
import { adPlan } from "../../../../tests/helpers/research-fixtures";
import {
  AdTestInputsSchema, CreateExperimentSchema, MODEL_LABELS, MODEL_TYPES, ResearchResultSchema, businessView, validateResult,
} from "@/products/prove/research/types";

const ad = (i: number, extra: Record<string, unknown> = {}) => ({ id: `ad${i}`, name: `Ad ${i}`, format: "text", headline: `Headline number ${i}`, ...extra });
const ads = (n: number) => Array.from({ length: n }, (_, i) => ad(i + 1));
const base = { goal: "sign_ups" };

const AUDIENCE = { description: "Owners of independent dental clinics in Texas", jobTitles: ["Practice owner"] };
const BRIEF = "We sell an AI receptionist that answers missed calls for dental clinics.";

async function mockAdResult(n = 3) {
  let t = 0;
  const e = mockEngine({ now: () => (t += 1000), durationMs: 1 });
  const tenantId = randomUUID();
  const inputs = AdTestInputsSchema.parse({ ...base, ads: ads(n) });
  const audience = CreateExperimentSchema.parse({ modelType: "ad_test", brief: BRIEF, audience: AUDIENCE, inputs }).audience;
  const id = await e.createExperiment(adPlan(tenantId, { brief: BRIEF, audience, inputs }));
  return (await e.getResults({ tenantId, experimentId: id })).result;
}

describe("Ad test model", () => {
  it("is a research model with a business-facing name", () => {
    expect(MODEL_TYPES).toContain("ad_test");
    expect(MODEL_LABELS.ad_test.name).toBe("Ad test");
    expect(MODEL_LABELS.ad_test.summary).not.toMatch(/tinytroupe/i);
  });

  it("accepts 2 and 20 ads, refuses 1 and 21", () => {
    expect(AdTestInputsSchema.safeParse({ ...base, ads: ads(2) }).success).toBe(true);
    expect(AdTestInputsSchema.safeParse({ ...base, ads: ads(20) }).success).toBe(true);
    expect(AdTestInputsSchema.safeParse({ ...base, ads: ads(1) }).success).toBe(false);
    expect(AdTestInputsSchema.safeParse({ ...base, ads: ads(21) }).success).toBe(false);
  });

  it("text ad with only a headline is valid, and defaults fill the panel", () => {
    const p = AdTestInputsSchema.parse({ ...base, ads: [ad(1), ad(2)] });
    expect(p.personaCount).toBe(20);
    expect(p.groupSize).toBe(5);
    expect(p.rounds).toBe(2);
    expect(p.segments).toEqual([]);
  });

  it("refuses an ad with nothing to judge", () => {
    expect(AdTestInputsSchema.safeParse({ ...base, ads: [ad(1), { id: "x", name: "Empty", format: "text" }] }).success).toBe(false);
  });

  it("image ad without imageAssetId refused; with one accepted", () => {
    expect(AdTestInputsSchema.safeParse({ ...base, ads: [ad(1), ad(2, { format: "image" })] }).success).toBe(false);
    expect(AdTestInputsSchema.safeParse({ ...base, ads: [ad(1), ad(2, { format: "image", imageAssetId: randomUUID() })] }).success).toBe(true);
  });

  it("video ad without script refused", () => {
    expect(AdTestInputsSchema.safeParse({ ...base, ads: [ad(1), ad(2, { format: "video_script" })] }).success).toBe(false);
    expect(AdTestInputsSchema.safeParse({ ...base, ads: [ad(1), ad(2, { format: "video_script", script: "Open on a busy front desk." })] }).success).toBe(true);
  });

  it("duplicate ad ids refused", () => {
    expect(AdTestInputsSchema.safeParse({ ...base, ads: [ad(1), ad(1)] }).success).toBe(false);
  });

  it("enforces the panel limits", () => {
    expect(AdTestInputsSchema.safeParse({ ...base, ads: ads(2), personaCount: 9 }).success).toBe(false);
    expect(AdTestInputsSchema.safeParse({ ...base, ads: ads(2), personaCount: 51 }).success).toBe(false);
    expect(AdTestInputsSchema.safeParse({ ...base, ads: ads(2), groupSize: 3 }).success).toBe(false);
    expect(AdTestInputsSchema.safeParse({ ...base, ads: ads(2), rounds: 4 }).success).toBe(false);
    expect(AdTestInputsSchema.safeParse({ goal: "likes", ads: ads(2) }).success).toBe(false);
  });

  it("strips control characters from ad text", () => {
    const p = AdTestInputsSchema.parse({ ...base, ads: [ad(1, { headline: "Hello\u0007 there‮" }), ad(2)] });
    expect(p.ads[0].headline).toBe("Hello there");
  });

  it("create schema: buyer_panel input unchanged still parses; ad_test takes ad inputs", () => {
    const bp = CreateExperimentSchema.parse({ modelType: "buyer_panel", brief: BRIEF, audience: AUDIENCE, inputs: { options: ["A", "B"] } });
    expect(bp.inputs).toMatchObject({ options: ["A", "B"], personaCount: 20 });
    const at = CreateExperimentSchema.parse({ modelType: "ad_test", brief: BRIEF, audience: AUDIENCE, inputs: { ...base, ads: ads(2) } });
    expect(at.modelType).toBe("ad_test");
    expect(CreateExperimentSchema.safeParse({ modelType: "ad_test", brief: BRIEF, audience: AUDIENCE, inputs: { options: ["A"] } }).success).toBe(false);
  });

  it("ad_test result without adTest block is invalid", async () => {
    const r = await mockAdResult();
    expect(validateResult(r).ok).toBe(true);
    const rest: Record<string, unknown> = { ...r };
    delete rest.adTest;
    expect(validateResult(rest).ok).toBe(false);
  });

  it("shortlist pointing at an unknown ad id is invalid", async () => {
    const r = structuredClone(await mockAdResult()) as unknown as { adTest: { shortlist: { adId?: string; rewriteOf?: string }[] } };
    r.adTest.shortlist[0] = { ...r.adTest.shortlist[0], adId: "nope", rewriteOf: undefined };
    expect(validateResult(r).ok).toBe(false);
  });

  it("businessView keeps adTest and hides engine details", async () => {
    const v = businessView(ResearchResultSchema.parse(await mockAdResult()));
    expect(v.adTest?.ads.length).toBe(3);
    expect(JSON.stringify(v)).not.toMatch(/"engine"|engineCommit|llmModel|amountCents/);
  });
});

describe("demo ad test verdict (live QA: the verdict named Ad 2 while the scoreboard put Ad 1 first)", () => {
  it("names the ad that is first on the scoreboard, whatever the seed", async () => {
    for (let i = 0; i < 25; i++) {
      const r = await mockAdResult(2 + (i % 4));
      const top = [...r.scores].sort((a, b) => b.score - a.score)[0];
      expect(r.verdict).toContain(`"${top.label}" did best with a score of ${top.score} out of 100`);
    }
  });
});
