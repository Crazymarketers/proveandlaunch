/**
 * Cleaning and grouping errors for the problem list. Pure functions, no database, safe to run anywhere (including the
 * browser-report route). What is kept: the error type, a cleaned message, cleaned stack frames from our own code and
 * where it happened. What never is: emails, phone numbers, keys, tokens, ids, quoted values (which can hold names or
 * what someone typed), long numbers, IP addresses and query strings.
 */

import { createHash } from "node:crypto";
import { scrubPath, scrubText } from "@/shared/observability/sentry";

/** How a problem is first sorted: Claude can fix it in code, a person must act (keys, money, accounts), or it's a blip. */
export type Sort = "claude_fix" | "needs_you" | "watch";
/** Where an error was caught: a page/action/route on the server, a background job step, or a person's browser. */
export type Source = "server" | "job" | "browser";

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const PHONE = /\+?\d[\d\s().-]{7,}\d/g;
const QUOTED = /(["'`“‘])(?:(?!\1).){1,200}\1/g;
const LONG_NUMBER = /\b\d{4,}\b/g;
const URL_QUERY = /(https?:\/\/[^\s?#]+)[?#][^\s]*/g;

/** The message with personal data and secrets blanked, on one line, at most 500 characters. */
export function cleanMessage(raw: string): string {
  const s = String(raw ?? "")
    .replace(URL_QUERY, "$1")
    .replace(UUID, "[id]");
  return scrubText(s)
    .replace(QUOTED, "$1…$1")
    .replace(PHONE, "[number]")
    .replace(LONG_NUMBER, "[number]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500) || "(no message)";
}

/** Stack frames from our own code only (no node_modules, no Next internals), cleaned, at most 2,000 characters. */
export function cleanStack(raw: string | undefined): string | null {
  if (!raw) return null;
  const frames = raw.split("\n").slice(1)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("at ") && !l.includes("node_modules") && !l.includes("node:internal"))
    .map((l) => scrubText(l.replace(UUID, "[id]")).replace(/\(?(?:file:\/\/)?\/[^\s()]*?\/(?=(app|products|platform|shared|components|instrumentation)\b)/, "("))
    .slice(0, 15);
  return frames.length ? frames.join("\n").slice(0, 2000) : null;
}

/** The place an error happened, as a route pattern or job step: query strings, tokens and ids blanked. */
export function cleanArea(raw: string | undefined): string {
  const a = scrubPath(String(raw ?? "").trim()) ?? "";
  return a.replace(/[^\x20-\x7e]/g, "").slice(0, 200) || "unknown";
}

/** The error type (TypeError, RangeError…), restricted to a plain identifier. */
export function cleanType(raw: string | undefined): string {
  const t = String(raw ?? "").trim();
  return /^[A-Za-z_$][\w$]{0,99}$/.test(t) ? t : "Error";
}

/**
 * Groups repeats: the same source, place, type and cleaned message is one problem. Digits are folded so counts,
 * row numbers and sizes in a message don't split one bug into many.
 */
export function fingerprint(p: { source: Source; area: string; errorType: string; message: string }): string {
  const msg = p.message.toLowerCase().replace(/\d+/g, "#");
  return createHash("sha256").update([p.source, p.area, p.errorType, msg].join("\u0000")).digest("hex");
}

const NEEDS_YOU = [
  /\b[A-Z][A-Z0-9_]{2,}\b.*\b(is not set|not set|missing|isn'?t set)\b/,
  /\bnot configured\b/i, /\bunauthori[sz]ed\b/i, /\b(401|402|403)\b/, /\binvalid (api )?key\b/i, /\bapi key\b.*\b(invalid|revoked|expired)\b/i,
  /\b(out of|no|insufficient) credits?\b/i, /\binsufficient_quota\b/i, /\bquota\b/i, /\bcard\b.*\b(declined|failed|expired)\b/i,
  /\bpayment required\b/i, /\bsubscription\b.*\b(expired|cancel+ed|past due)\b/i, /\bswitched on\b/i,
];
const WATCH = [/\bfetch failed\b/i, /\btimed? ?out\b/i, /\btimeout\b/i, /\bECONNRESET\b/, /\bECONNREFUSED\b/, /\bsocket hang up\b/i, /\bnetwork\b/i, /\b(502|503|504)\b/, /\baborted\b/i];

/** First sort, by rules. Network blips that keep coming back are promoted when they are counted (see problems.ts). */
export function sortProblem(p: { errorType: string; message: string }): Sort {
  const text = `${p.errorType}: ${p.message}`;
  if (NEEDS_YOU.some((r) => r.test(text))) return "needs_you";
  if (WATCH.some((r) => r.test(text))) return "watch";
  return "claude_fix";
}
