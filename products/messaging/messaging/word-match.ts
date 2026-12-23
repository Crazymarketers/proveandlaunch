/**
 * The gateway's word matching, with no imports, so the message box can show the super admin's warning words in red
 * while the person types (BetaSMS spec, business rule XIII: "notified if the message contains a spam word ... shown in
 * red", and the sender decides whether to send). It is a line-for-line copy of sms/gateway policy/ContentFilter.kt
 * (tokens and containsRun), so a word is shown here exactly when the gateway would match it.
 *
 * Only 'warn' rules ever reach the browser (messaging.my_warn_words, migration 0095). Spam, block and hold words stay
 * on the platform, so the list can't be read and dodged.
 */

/** A warning word the super admin set, as the business receives it. */
export type WarnWord = { pattern: string; reason: string; appliesTo: "text" | "sender"; country: string | null; network: string | null };

/** Look-alike characters spammers use to dodge word lists (ContentFilter.leet). */
const LEET: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", $: "s" };

/**
 * Lower-cases, maps look-alikes, splits on anything that isn't a letter or digit, then joins runs of single characters
 * ("b.e.t.9.j.a" becomes "bet9ja"). The same function runs on rules and texts, so they line up.
 */
export function wordTokens(text: string): string[] {
  const mapped = [...text.toLowerCase()].map((c) => LEET[c] ?? c).join("");
  const raw = mapped.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 0);
  const out: string[] = [];
  let run = "";
  for (const tok of raw) {
    if ([...tok].length === 1) { run += tok; continue; }
    if (run) { out.push(run); run = ""; }
    out.push(tok);
  }
  if (run) out.push(run);
  return out;
}

/** Whether `needle` appears as consecutive whole tokens in `hay`. */
function containsRun(hay: string[], needle: string[]): boolean {
  if (!needle.length || needle.length > hay.length) return false;
  outer: for (let i = 0; i <= hay.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

/**
 * The warning words a message (or a sender name) contains, for the country and network it goes to (null = any).
 * A rule that looks like a link or domain matches anywhere in the lower-cased text, as the gateway's link rules do.
 */
export function warnHits(text: string, sender: string, words: readonly WarnWord[], country: string | null = null): WarnWord[] {
  const t = wordTokens(text);
  const lower = text.toLowerCase();
  const name = wordTokens(sender).join("");
  const hits: WarnWord[] = [];
  for (const w of words) {
    if (country && w.country && w.country !== country) continue;
    const isLink = /[./]/.test(w.pattern) && !/\s/.test(w.pattern);
    const hit = w.appliesTo === "sender"
      ? (() => { const needle = wordTokens(w.pattern).join(""); return needle.length > 0 && name.includes(needle); })()
      : isLink ? lower.includes(w.pattern.toLowerCase()) : containsRun(t, wordTokens(w.pattern));
    if (hit && !hits.some((h) => h.pattern === w.pattern && h.appliesTo === w.appliesTo)) hits.push(w);
  }
  return hits;
}
