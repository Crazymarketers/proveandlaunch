/**
 * Keeps simulated research from being passed off as real customers. What an AI persona "said" is not a testimonial,
 * and a simulated share is not proof: the US FTC rule on fake reviews and testimonials (16 CFR 465, 2024) and the UK
 * CAP Code (rule 3.7, claims need evidence) both forbid it (docs/industry/research/RULES.md; findings IND-010).
 * Ads and anything else that leaves Prove check their copy here before it goes out.
 */
import type { BusinessResult } from "./types";

/** Why copy was refused: it quotes a simulated person, or states a share of buyers as fact. */
export type SimulatedClaim = "quote" | "share";

/** How many words in a row from a simulated person's answer make a quote. Six avoids flagging common phrases. */
const QUOTE_WORDS = 6;
const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s'’]/gu, " ").split(/\s+/).filter(Boolean);
const PEOPLE = String.raw`(?:buyers|customers|people|users|clients|owners|businesses|shoppers|respondents|companies|practices|clinics|teams|managers|parents|patients|[a-z]+ owners)`;
/** "72% of clinic owners", "9 in 10 buyers", "nine out of ten customers". */
const SHARE = new RegExp(
  String.raw`\b\d{1,3}\s?%\s+of\s+(?:\w+\s+){0,2}${PEOPLE}\b|\b(?:\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:in|out of)\s+(?:\d{1,3}|ten)\s+(?:\w+\s+){0,2}${PEOPLE}\b`, "i");

/** The simulated-research claims in a piece of copy made from this result, or an empty list. */
export function simulatedClaimsIn(copy: string, r: BusinessResult): SimulatedClaim[] {
  const out: SimulatedClaim[] = [];
  const text = ` ${words(copy).join(" ")} `;
  const said = r.personaReactions.flatMap((p) => [p.quote, p.finalPosition, p.firstReaction]);
  const quoted = said.some((s) => {
    const w = words(s);
    for (let i = 0; i + QUOTE_WORDS <= w.length; i++) if (text.includes(` ${w.slice(i, i + QUOTE_WORDS).join(" ")} `)) return true;
    return false;
  });
  if (quoted) out.push("quote");
  if (SHARE.test(copy)) out.push("share");
  return out;
}

/** What the person sees when copy is refused. Says why and how to fix it, without blame. */
export const SIMULATED_CLAIM_MESSAGE =
  "This ad uses the simulated people’s words or figures as if real customers said them. Simulated research can guide your message but can’t be quoted or used as proof. Rewrite it in your own words, or use real customer reviews you can show.";
