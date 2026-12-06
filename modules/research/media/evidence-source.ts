import "server-only";
import { registerEvidenceSource, type EvidenceDraft } from "../evidence";
import { mediaIdsOf } from "../types";
import type { Actor } from "@/modules/identity/permissions";
import type { Result } from "../tx";
import { evidenceForEngine, mediaEvidenceFor, type CreativeEvidence } from "./analysis";
import { engineMediaFacts } from "./facts";

/**
 * What was seen and heard in the business's own files, as evidence for every research model: the Idea test's product
 * photos, packaging or demo video, the Reaction test's post pictures and video, and video and audio ads. Each file
 * becomes one item (kind business_data, no link), numbered with the rest (E1, E2...), so personas are drafted with it
 * and engines can cite it.
 *
 * The text comes out of the business's file, so it goes through the same guard as ad copy (engineMediaFacts). Prepare
 * waits until every file is ready, so a file that isn't ready here was deleted or refused, and is left out.
 */

const MAX_FILES = 8;
const SNIPPET = 600;
const NAMES: Record<CreativeEvidence["kind"], string> = { image: "picture", video: "video", audio: "sound file" };
const clock = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

/** One file as an evidence item: what is on screen, what is said, any price or offer, and the length. */
export function mediaEvidenceDraft(e: CreativeEvidence, n: number): EvidenceDraft {
  const f = engineMediaFacts(e);
  const len = f.duration_s ? ` (${clock(f.duration_s)})` : "";
  const parts: string[] = [];
  const onScreen = [...new Set(f.frames.flatMap((x) => x.text_on_screen))].slice(0, 6);
  if (onScreen.length) parts.push(`On screen: ${onScreen.map((x) => `"${x}"`).join(", ")}.`);
  const offers = [...new Set(f.frames.flatMap((x) => x.price_or_offer))].slice(0, 3);
  if (offers.length) parts.push(`Price or offer shown: ${offers.join(", ")}.`);
  const scenes = [...new Set(f.frames.flatMap((x) => x.interpreted))].slice(0, 3);
  if (scenes.length) parts.push(`Shows: ${scenes.join("; ")}.`);
  if (f.frames.some((x) => x.product_visible)) parts.push("The product is shown.");
  if (f.transcript.length) parts.push(`Said: "${f.transcript.map((x) => x.text).join(" ").slice(0, 300)}"`);
  else if (f.kind !== "image") parts.push("No speech heard.");
  return {
    source: "media", kind: "business_data", url: null, publishedAt: null,
    title: `Your ${NAMES[f.kind]} ${n}${len}: what it shows and says`,
    snippet: (parts.join(" ") || "Nothing readable was found in it.").slice(0, SNIPPET),
  };
}

/** "What we saw and heard" on the upload screen: the evidence text, problems found with their times, and what couldn't be checked. */
export type MediaSummary = { title: string; snippet: string; problems: { at: string; severity: "high" | "medium" | "low"; message: string }[]; limits: string[]; complete: boolean };

/** One file's summary for the person who uploaded it. Built from the guarded facts; no tool or model names. */
export function mediaSummary(e: CreativeEvidence): MediaSummary {
  const d = mediaEvidenceDraft(e, 0);
  const rank = { high: 0, medium: 1, low: 2 } as const;
  return {
    title: d.title.replace(/ 0(?= |:)/, ""), snippet: d.snippet,
    problems: [...e.flags].sort((a, b) => rank[a.severity] - rank[b.severity] || a.from - b.from).slice(0, 6).map((f) => ({ at: f.range, severity: f.severity, message: f.message })),
    limits: e.limitations.slice(0, 4), complete: e.coverage === "complete",
  };
}

/** mediaSummary for one of the business's files (research.workspace), or why it isn't ready. */
export async function mediaSummaryFor(actor: Actor, assetId: string): Promise<Result<MediaSummary>> {
  const r = await mediaEvidenceFor(actor, assetId);
  return r.ok ? { ...r, data: mediaSummary({ ...r.data, analysedBy: { scanner: "", transcriber: "", visionModel: null, ...r.data.analysedBy } }) } : r;
}

registerEvidenceSource({
  key: "media",
  gather: async (c) => {
    const out: EvidenceDraft[] = [];
    for (const id of mediaIdsOf(c.inputs).slice(0, MAX_FILES)) {
      const e = await evidenceForEngine(c.q, c.tenantId, id);
      if (e) out.push(mediaEvidenceDraft(e, out.length + 1));
    }
    return out;
  },
});
