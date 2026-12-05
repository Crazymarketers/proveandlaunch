/**
 * What a customer said, made safe to leave the sales module (sales.objection_heard): emails, phone numbers, links and the
 * names we know on the lead are taken out, and it is cut to 200 characters. Learning only ever sees this cleaned text.
 */
export const PHRASE_MAX = 200;

const EMAIL = /[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}/gi;
const LINK = /\b(?:https?:\/\/|www\.)\S+/gi;
// Seven or more digits with spaces, dots, dashes or brackets between them: phone numbers in any common format.
const PHONE = /\+?\(?\d[\d\s().-]{5,}\d/g;
const TITLES = /^(dr|mr|mrs|ms|miss|prof)\.?$/i;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Strips control characters and people's names from a phrase before it is kept for learning. */
export function cleanPhrase(text: string, names: (string | null | undefined)[]): string {
  let s = String(text ?? "").replace(/[\u0000-\u001F\u007F]/g, " ");
  s = s.replace(EMAIL, " ").replace(LINK, " ").replace(PHONE, " ");
  // Whole names first, then each word of a person's name (first or last name alone), longest first.
  const words = new Set<string>();
  for (const n of names) {
    if (!n) continue;
    words.add(n.trim());
    for (const w of n.split(/\s+/)) if (w.length >= 3 && !TITLES.test(w)) words.add(w.replace(/[.,]$/, ""));
  }
  for (const w of [...words].filter(Boolean).sort((a, b) => b.length - a.length)) s = s.replace(new RegExp(`\\b${escape(w)}\\b`, "gi"), " ");
  s = s.replace(/\s+([,.;:!?])/g, "$1").replace(/\s{2,}/g, " ").replace(/^[\s,.;:!?-]+|[\s,;:-]+$/g, "").trim();
  if (!/[a-z]{2,}/i.test(s)) return "";
  return s.length > PHRASE_MAX ? s.slice(0, PHRASE_MAX - 1).trimEnd() + "…" : s;
}
