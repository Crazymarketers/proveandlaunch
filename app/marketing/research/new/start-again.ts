/**
 * "Start again with this brief" (pure, for the client): puts a saved experiment's brief, audience and inputs back on the
 * wizard's fields, so a draft that can't go ahead (a video ad on a site that can't look at files, a failed run) can be
 * fixed without typing it all again. Uses the smart brief's filler for the shared and per-model fields, then the ads.
 * Video and sound ads come back as video scripts when files can't be looked at (their copy kept, the script to add);
 * uploaded images are kept by their id.
 */
import type { ResearchModel } from "@/products/prove/research/models";
import { fillFromBrief, type BriefForm } from "./brief-fill";
import type { Ad, Inputs } from "./ModelInputs";

/** A saved experiment's brief, audience and inputs, as the wizard needs them to start again. */
export type Saved = { brief: string; audience: { description: string; industries?: string[]; companySizes?: string[]; locations?: string[]; jobTitles?: string[] }; inputs: unknown };

const str = (x: unknown) => (typeof x === "string" ? x : "");

/**
 * Rebuilds the wizard's form from an earlier experiment ("Start again with this brief"), keeping only fields the
 * chosen model accepts and within the plan's limits.
 */
export function fromSaved(saved: Saved, key: ResearchModel["key"], base: Inputs, maxPersonas: number, media: boolean): { form: BriefForm; inputs: Inputs } {
  const a = saved.audience;
  const p = { brief: saved.brief, audience: { description: a.description, industries: a.industries ?? [], companySizes: a.companySizes ?? [], locations: a.locations ?? [], jobTitles: a.jobTitles ?? [] },
    inputs: (saved.inputs && typeof saved.inputs === "object" ? saved.inputs : {}) as Record<string, unknown> };
  const r = fillFromBrief(p, key, base, [], maxPersonas);
  const i = p.inputs;
  if (typeof i.rounds === "number") r.inputs.rounds = i.rounds;
  if (key === "ad" && Array.isArray(i.ads)) {
    const ads = (i.ads as Record<string, unknown>[]).map((x, n): Ad => {
      const f = str(x.format) as Ad["format"];
      const av = f === "video" || f === "audio";
      return { name: str(x.name) || `Ad ${n + 1}`, format: av && !media ? "video_script" : (["text", "image", "video_script", "video", "audio"].includes(f) ? f : "text"),
        headline: str(x.headline), body: str(x.body), cta: str(x.cta), script: str(x.script),
        imageAssetId: f === "image" ? str(x.imageAssetId) : "", imageName: f === "image" && x.imageAssetId ? "Uploaded earlier" : "", file: [] };
    });
    if (ads.length >= 2) r.inputs.ads = ads;
  }
  return r;
}
