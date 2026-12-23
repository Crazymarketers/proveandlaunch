/**
 * How many parts an SMS takes and in which encoding: the same rules as the gateway (sms/gateway text/SmsText.kt), so
 * the count the composer shows in the browser is the count charged. No imports, so it can run in the browser too.
 */

const BASIC = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\u001bÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?" +
  "¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const BASIC_SET = new Set([...BASIC].filter((c) => c !== "\u001b"));
/** GSM extension table characters: each takes two septets. */
export const EXT_SET = new Set(["\f", "^", "{", "}", "\\", "[", "~", "]", "|", "€"]);

/** GSM-7 when every character is in the GSM tables, otherwise UCS-2 (as the gateway decides). */
export function smsEncoding(text: string): "gsm7" | "ucs2" {
  for (const c of text) if (!BASIC_SET.has(c) && !EXT_SET.has(c)) return "ucs2";
  return "gsm7";
}

/**
 * Parts a text takes, counted by the same cutting the gateway sends with: 160/153 septets for GSM-7 (an extension
 * character is never split), 70/67 UTF-16 units for UCS-2 (an emoji's two halves are never split).
 */
export function smsParts(text: string): { parts: number; encoding: "gsm7" | "ucs2" } {
  const encoding = smsEncoding(text);
  if (encoding === "gsm7") {
    const units = [...text].map((c) => (EXT_SET.has(c) ? 2 : 1));
    if (units.reduce((a, b) => a + b, 0) <= 160) return { parts: 1, encoding };
    let parts = 0, used = 0;
    for (const u of units) { if (used + u > 153) { parts++; used = 0; } used += u; }
    return { parts: parts + 1, encoding };
  }
  if (text.length <= 70) return { parts: 1, encoding };
  let parts = 0, used = 0;
  for (const c of text) { const u = c.length; if (used + u > 67) { parts++; used = 0; } used += u; }
  return { parts: parts + 1, encoding };
}

