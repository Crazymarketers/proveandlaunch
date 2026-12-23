import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { AdBreakdown } from "@/app/marketing/experiments/[experimentId]/results/Sections";
import { AD_RUBRIC, type BusinessResult } from "@/products/prove/research/types";

/** Multimodal step 6, results: each ad's expert review (kept apart from the simulated audience) and, for video and sound, where people stopped. */
const dims = { attention: 70, emotion: 60, trust: 55, intent: 62, memorability: 58, differentiation: 50, objectionRate: 0.2 };
const ad = (rank: number, name: string, extra: object = {}) => ({ rank, adId: `ad-${rank}`, name, overall: 80 - rank * 10, dimensions: dims, strengths: [], weaknesses: [], topObjections: [], movedInDiscussion: "none" as const, ...extra });
const critique = {
  score: 64,
  criteria: AD_RUBRIC.map((key, i) => ({ key, score: i === 0 ? 2 : 4, why: i === 0 ? "The first second is a logo on black." : "Clear.", evidence: i === 0 ? ["0:00–0:02", "said 0:01"] : [] })),
  topFixes: ["Open on the missed call, not the logo."],
};
const media = { kind: "video" as const, durationSeconds: 30, hookHold: 0.62, soundOff: 40, voiceMatch: 85, brandAt: 9, brandShare: 0.7, watchedThrough: 0.35,
  moments: [{ at: 4, range: "0:04–0:06", stopped: 0.23, reasons: ["Didn’t see what it was for"], seen: "A logo on black", said: "Welcome to" }], coverage: "partial" as const };
const r = (ads: object[]) => ({ adTest: { goal: "clicks", ads, segmentDifferences: [], rewrites: [], shortlist: [] } }) as unknown as BusinessResult;

describe("Ad results: expert review and moments", () => {
  it("shows each ad's expert review per criterion with its evidence and top fixes, labelled apart from the audience", () => {
    const html = renderToStaticMarkup(<AdBreakdown r={r([ad(1, "Missed calls", { critique, media }), ad(2, "Logo first")])} />);
    expect(html).toContain("Ad by ad");
    expect(html).toContain("Expert review");
    expect(html).toContain("64");
    expect(html).toContain("Hook");
    expect(html).toContain("2 of 5");
    expect(html).toContain("The first second is a logo on black.");
    expect(html).toContain("0:00–0:02");
    expect(html).toContain("Open on the missed call, not the logo.");
    expect(html).toContain("not by the simulated audience");
  });
  it("for a video: first 3 seconds held, watched to the end, sound off, brand, and the moments people stopped", () => {
    const html = renderToStaticMarkup(<AdBreakdown r={r([ad(1, "Missed calls", { critique, media }), ad(2, "Logo first")])} />);
    for (const s of ["62%", "35%", "40", "85", "0:09", "0:04–0:06", "23% stopped", "Didn’t see what it was for", "A logo on black", "Welcome to", "Part of the file couldn’t be checked"]) expect(html).toContain(s);
  });
  it("shows nothing when no ad has a review or moments, and nothing for other models", () => {
    expect(renderToStaticMarkup(<AdBreakdown r={r([ad(1, "A"), ad(2, "B")])} />)).toBe("");
    expect(renderToStaticMarkup(<AdBreakdown r={{} as BusinessResult} />)).toBe("");
  });
});
