import { cleanText, neutralize } from "@/shared/security/prompt-guard";
import type { Ad, AdRewrite, AdTestInputs } from "./types";

/**
 * Prompt-injection guard for Ad tests. Ad copy, brand notes and competitor notes are the business's own text, but they
 * end up in front of an LLM, so instruction-like sentences are replaced before anything goes to the engine (the engine
 * also fences them as "an ad you are looking at"). Rewrites coming back are checked the other way: they may not add a
 * link, email address or phone number that none of the original ads had, nor any tag or instruction.
 */

const guard = (s: string | undefined, max: number, count: { n: number }) => {
  if (s === undefined) return undefined;
  const { text, hits } = neutralize(cleanText(s, max));
  count.n += hits.length;
  return text || undefined;
};

/** Cleans ad text before it reaches an engine: removes instruction-like text and counts how much was removed. */
export function guardAdInputs(inputs: AdTestInputs): { inputs: AdTestInputs; hits: number } {
  const c = { n: 0 };
  const ads = inputs.ads.map((a) => ({
    ...a,
    name: guard(a.name, 80, c) ?? a.id,
    headline: guard(a.headline, 150, c), body: guard(a.body, 1500, c), offer: guard(a.offer, 300, c), cta: guard(a.cta, 60, c), script: guard(a.script, 4000, c),
  })).map((a) => Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined)) as Ad);
  return {
    inputs: {
      ...inputs, ads,
      brand: guard(inputs.brand, 1500, c),
      competitorNotes: inputs.competitorNotes.map((x) => guard(x, 600, c) ?? "").filter(Boolean),
      questions: inputs.questions.map((x) => guard(x, 300, c) ?? "").filter(Boolean),
      segments: inputs.segments.map((x) => guard(x, 120, c) ?? "").filter(Boolean),
    },
    hits: c.n,
  };
}

const URL_RE = /\b(?:https?:\/\/[^\s<>"')]+|(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|co|ai|app|dev|example|xyz|info|biz|us|uk|me|ly|gg)\b[^\s<>"')]*)/gi;
const EMAIL_RE = /[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}/gi;
const PHONE_RE = /(?:\+?\d[\s().-]*){7,}/g;
const TAG_RE = /<\/?\s*[a-z_][a-z0-9_-]*[^>]*>/i;

const host = (u: string) => u.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/?#]/)[0];
const digits = (p: string) => p.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");

function contacts(text: string) {
  return {
    hosts: new Set((text.match(URL_RE) ?? []).map(host)),
    emails: new Set((text.match(EMAIL_RE) ?? []).map((e) => e.toLowerCase())),
    phones: new Set((text.match(PHONE_RE) ?? []).map(digits).filter((d) => d.length >= 7)),
  };
}

const FIELDS = ["headline", "body", "cta", "offer", "script"] as const;
const adText = (a: Partial<Record<(typeof FIELDS)[number] | "name", string>>) => FIELDS.map((f) => a[f] ?? "").join("\n");

/** Keeps only rewrites that point at a real ad in the test, and counts the ones dropped. */
export function checkRewrites(rewrites: AdRewrite[], ads: Ad[]): { kept: AdRewrite[]; dropped: number } {
  const ids = new Set(ads.map((a) => a.id));
  const allowed = contacts(ads.map(adText).join("\n"));
  const kept: AdRewrite[] = [];
  for (const r of rewrites) {
    const text = adText(r) + "\n" + r.whatChanged.join("\n");
    const found = contacts(text.replace(EMAIL_RE, (e) => ` ${e} `));
    const emailHosts = new Set([...found.emails].map((e) => e.split("@")[1]));
    const bad = !ids.has(r.ofAdId)
      || TAG_RE.test(text)
      || neutralize(text).hits.length > 0
      || [...found.emails].some((e) => !allowed.emails.has(e))
      || [...found.hosts].some((h) => !allowed.hosts.has(h) && !emailHosts.has(h))
      || [...found.phones].some((p) => !allowed.phones.has(p));
    if (bad) continue;
    kept.push(r);
  }
  return { kept, dropped: rewrites.length - kept.length };
}
