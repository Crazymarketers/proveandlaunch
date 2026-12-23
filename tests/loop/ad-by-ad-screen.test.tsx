import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { AdByAd } from "@/app/marketing/learning/LearningView";
import type { LearningPage } from "@/products/prove/learning/view";

/** Multimodal step 7, Learning: each judged ad next to its real results. Aggregates only; no engine or provider name. */
const row = (n: number, extra: object = {}) => ({ adId: `ad-${n}`, label: `Ad ${n}`, format: "video", hasFile: true, predictedRank: n, audienceScore: 80 - n * 5, expertScore: 60 + n,
  impressions: 0, clicks: 0, ctr: null, actualRank: null, ...extra });
const sel = (rows: object[], summary: object) => ({ experimentId: "e", name: "Missed calls", modelName: "Ad", rows: [], changes: [], manual: { allowed: false, entries: [] },
  insight: { hidden: true }, creatives: { rows, summary } }) as unknown as NonNullable<LearningPage["selected"]>;

describe("Learning: ad by ad, predicted vs real", () => {
  it("before enough results, says how many ads count and when a winner is named", () => {
    const html = renderToStaticMarkup(<AdByAd sel={sel([row(1), row(2)], { counted: 0, winner: null, testPicked: null, expertPicked: null })} />);
    expect(html).toContain("Ad by ad: predicted vs real");
    expect(html).toContain("0 of 2 ads have enough real results so far");
    expect(html).toContain("Not enough yet");
    expect(html).toContain("Video · we looked at and listened to the file");
  });

  it("names the real winner and whether the test and the expert review picked it", () => {
    const html = renderToStaticMarkup(<AdByAd sel={sel([row(1, { impressions: 1500, clicks: 15, ctr: 0.01, actualRank: 2 }), row(2, { impressions: 1500, clicks: 45, ctr: 0.03, actualRank: 1 })],
      { counted: 2, winner: "Ad 2", testPicked: false, expertPicked: true })} />);
    expect(html).toContain("“Ad 2” got the best real click rate. The test did not pick it first, and the expert review rated it highest.");
    expect(html).toContain("3.00%");
    expect(html).toContain("#1");
    expect(html.toLowerCase()).not.toMatch(/tinytroupe|mock|engine/);
  });
});
