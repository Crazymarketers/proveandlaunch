import { describe, it, expect } from "vitest";
import { creativeTable } from "@/products/prove/learning/creatives";

/**
 * Multimodal step 7: each real ad result linked back to the creative the test judged (its format, whether it was a
 * file we looked at and listened to, its predicted rank, audience and expert scores), so the Learning area can say
 * whether the test, and the expert review, picked the real winner. The start of labelled data, per business only.
 */
const creatives = [
  { adId: "ad-1", label: "Missed calls video", format: "video", hasFile: true, predictedRank: 1, audienceScore: 72, expertScore: 58 },
  { adId: "ad-2", label: "Calm desk", format: "image", hasFile: true, predictedRank: 2, audienceScore: 65, expertScore: 81 },
  { adId: "ad-3", label: "Plain text", format: "text", hasFile: false, predictedRank: 3, audienceScore: 40, expertScore: null },
];
const stat = (optionLabel: string, impressions: number, clicks: number) => ({ optionLabel, impressions, clicks, conversions: 0, ctr: impressions ? clicks / impressions : 0 });

describe("creativeTable", () => {
  it("ranks the ads that had enough impressions by real click rate, next to the predicted rank", () => {
    const t = creativeTable(creatives, [stat("Missed calls video", 4000, 40), stat("Calm desk", 5000, 150), stat("Plain text", 300, 30)]);
    expect(t.rows.map((r) => [r.label, r.predictedRank, r.actualRank])).toEqual([["Missed calls video", 1, 2], ["Calm desk", 2, 1], ["Plain text", 3, null]]);
    expect(t.rows[1].ctr).toBeCloseTo(0.03);
    expect(t.rows[2].ctr).toBeNull(); // under 1,000 impressions: not counted yet
    expect(t.summary).toEqual({ counted: 2, winner: "Calm desk", testPicked: false, expertPicked: true });
  });
  it("waits until at least two ads have enough impressions", () => {
    const t = creativeTable(creatives, [stat("Missed calls video", 4000, 40)]);
    expect(t.summary).toEqual({ counted: 1, winner: null, testPicked: null, expertPicked: null });
  });
  it("leaves out ads that were never run, and has no rows when the test wasn't an Ad test", () => {
    expect(creativeTable(creatives, []).rows.every((r) => r.impressions === 0 && r.actualRank === null)).toBe(true);
    expect(creativeTable([], [stat("x", 5000, 50)]).rows).toEqual([]);
  });
});
