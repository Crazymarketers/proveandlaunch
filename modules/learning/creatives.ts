import { SCORE_IMPRESSIONS, type AdStat } from "./aggregate";

/**
 * Creative outcomes (multimodal step 7): each real ad result linked back to the creative the Ad test judged: its format,
 * whether it was a picture, video or sound file we looked at and listened to, its predicted rank and its audience and
 * expert scores. Pure. Ads count once they have SCORE_IMPRESSIONS impressions; a winner is named once two ads count.
 * This is the start of labelled data for later training, kept per business (never mixed across businesses).
 */

/** One judged creative, as the research module reports it (adCreatives). */
export type Creative = { adId: string; label: string; format: string; hasFile: boolean; predictedRank: number; audienceScore: number; expertScore: number | null };
/** One creative with what really happened. */
export type CreativeRow = Creative & { impressions: number; clicks: number; ctr: number | null; actualRank: number | null };
/** The table and whether the test (and the expert review) picked the real winner. */
export type CreativeTable = { rows: CreativeRow[]; summary: { counted: number; winner: string | null; testPicked: boolean | null; expertPicked: boolean | null } };

/**
 * Lines up each ad the research ranked with its real impressions and clicks, and says whether the test (and the
 * expert review) picked the real winner. This is how ad research earns, or loses, trust.
 */
export function creativeTable(creatives: Creative[], ads: AdStat[]): CreativeTable {
  const byLabel = new Map(ads.map((a) => [a.optionLabel, a]));
  const counted = ads.filter((a) => a.impressions >= SCORE_IMPRESSIONS && creatives.some((c) => c.label === a.optionLabel)).sort((a, b) => b.ctr - a.ctr);
  const rankOf = new Map(counted.map((a, i) => [a.optionLabel, i + 1]));
  const rows = [...creatives].sort((a, b) => a.predictedRank - b.predictedRank).map((c): CreativeRow => {
    const a = byLabel.get(c.label);
    const ok = !!a && a.impressions >= SCORE_IMPRESSIONS;
    return { ...c, impressions: a?.impressions ?? 0, clicks: a?.clicks ?? 0, ctr: ok ? a!.ctr : null, actualRank: rankOf.get(c.label) ?? null };
  });
  if (counted.length < 2) return { rows, summary: { counted: counted.length, winner: null, testPicked: null, expertPicked: null } };
  const winner = counted[0].optionLabel;
  const reviewed = creatives.filter((c) => c.expertScore !== null && rankOf.has(c.label)).sort((a, b) => b.expertScore! - a.expertScore!);
  const testTop = creatives.filter((c) => rankOf.has(c.label)).sort((a, b) => a.predictedRank - b.predictedRank)[0];
  return { rows, summary: { counted: counted.length, winner, testPicked: testTop?.label === winner, expertPicked: reviewed.length ? reviewed[0].label === winner : null } };
}
