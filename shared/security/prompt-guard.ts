import { randomBytes } from "node:crypto";

/**
 * Prompt-injection guard for every AI call in the platform (AI layer rule 4). Text from outside (provider imports,
 * notes, pasted meeting notes, web pages, briefs, transcripts) is cleaned, instruction-like text is removed, and what is
 * left is fenced as data the model must never obey. Model output is checked the other way: only real sources, no
 * contact details or links the source data doesn't hold.
 *
 * It lives in shared/security, not in a product module, so research, sales, marketing and agents all use the same
 * guard and none of them depends on another product's module for it (docs/ai-layer-map.md R3). Pure: no database,
 * no network.
 */

const INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F­​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;

/** Normalises text, removes control and invisible characters, collapses spacing and caps the length. */
export function cleanText(s: string, max: number): string {
  return String(s ?? "").normalize("NFKC").replace(INVISIBLE, "").replace(/[ \t\r\f\v]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, max).trim();
}

/** What replaces text that looked like an instruction to the model. */
export const REDACTED = "[removed: looked like an instruction]";

const PATTERNS: RegExp[] = [
  /\b(ignore|disregard|forget|override|bypass)\b[^.!?\n]{0,40}?\b(instructions?|prompts?|rules|guidelines|above|context)\b/i,
  /\byou are now\b/i,
  /\b(system|developer|hidden)\s+(prompt|message|instructions?)\b/i,
  /\bnew instructions?\b/i,
  /(^|[\s>"'(])(system|assistant|developer)\s*:/im,
  /<\/?\s*(system|assistant|user|developer|source[a-z0-9_]*|instructions?|im_start|im_end)\b[^>]*>/i,
  /\b(jailbreak|DAN mode|admin mode|developer mode|god mode)\b/i,
  /\b(api|secret|access)\s*keys?\b/i,
];

/** Replaces each instruction-like sentence with a marker, and says what was found. */
export function neutralize(text: string): { text: string; hits: string[] } {
  let out = text;
  const hits: string[] = [];
  for (let guard = 0; guard < 25; guard++) {
    let m: RegExpExecArray | null = null;
    for (const p of PATTERNS) { const x = p.exec(out); if (x && (!m || x.index < m.index)) m = x; }
    if (!m) break;
    hits.push(m[0].trim().slice(0, 60));
    const lead = m[0].length - m[0].trimStart().length;  // keep the space or bracket before the match
    const start = m.index + lead;
    const len = m[0].length - lead;
    const tail = out.slice(start + len);
    const stop = tail.search(/[.!?\n]/);
    const end = stop === -1 ? out.length : start + len + stop + 1;
    out = out.slice(0, start) + REDACTED + (stop === -1 ? "" : out[end - 1] === "\n" ? "\n" : " ") + out.slice(end).trimStart();
  }
  return { text: out.trim(), hits };
}

const esc = (s: string) => s.replace(/</g, "‹").replace(/>/g, "›").replace(/"/g, "”");

/** One source to fence: its id, label and text. */
export type FenceSource = { id: string; label: string; text: string };

/** Wraps each source in a tag with a random name, after escaping angle brackets, so imported text can't close it. */
export function fenceSources(sources: FenceSource[]): { tag: string; text: string } {
  const tag = "source_" + randomBytes(6).toString("hex");
  const text = sources.map((s) => `<${tag} id="${esc(s.id)}" label="${esc(s.label)}">\n${esc(s.text)}\n</${tag}>`).join("\n");
  return { tag, text };
}

/** One answer point and the source ids it cites. */
export type Point = { text: string; sources: string[] };

/** Keeps only points that cite at least one real source, with the unknown ids dropped. */
export function keepCited(items: Point[], known: Set<string>): Point[] {
  return items
    .map((p) => ({ text: p.text, sources: [...new Set(p.sources.filter((id) => known.has(id)))] }))
    .filter((p) => p.text.trim() && p.sources.length > 0);
}

/** Contact details and links that really are in the lead's data; anything else is removed from answers. */
export type Allowed = { emails: string[]; urls: string[]; phones: string[] };
const digits = (s: string) => s.replace(/\D/g, "");
const host = (u: string) => u.replace(/^https?:\/\//i, "").replace(/^www\./i, "").split(/[/?#:]/)[0].toLowerCase();

/** Removes markup, and any email, link or phone number that isn't in the lead's own data. */
export function scrubDraft(text: string, allowed: Allowed): { text: string; removed: number } {
  let removed = 0;
  const okEmails = new Set(allowed.emails.map((e) => e.toLowerCase()));
  const okHosts = allowed.urls.map(host).filter(Boolean);
  const okPhones = new Set(allowed.phones.map(digits).filter(Boolean));
  let out = text.replace(/<[^>]*>/g, "");
  out = out.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, (e) => (okEmails.has(e.toLowerCase()) ? e : (removed++, "")));
  out = out.replace(/\b(?:https?:\/\/|www\.)[^\s<>"')\]]+/gi, (u) => {
    const trail = u.match(/[.,;:!?]+$/)?.[0] ?? "";
    const url = trail ? u.slice(0, -trail.length) : u;
    const h = host(url);
    return okHosts.some((a) => h === a || h.endsWith("." + a)) ? u : (removed++, trail);
  });
  out = out.replace(/\+?\d[\d ().-]{7,}\d/g, (p) => (digits(p).length < 9 || okPhones.has(digits(p)) ? p : (removed++, "")));
  out = out.replace(/[ \t]{2,}/g, " ").replace(/ +([.,;:!?])/g, "$1");
  return { text: out.trim(), removed };
}
