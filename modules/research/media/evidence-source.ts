import "server-only";
import { registerEvidenceSource, type EvidenceDraft } from "../evidence";
import { mediaIdsOf } from "../types";
import { evidenceForEngine, type CreativeEvidence } from "./analysis";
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
