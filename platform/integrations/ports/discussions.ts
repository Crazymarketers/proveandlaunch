/**
 * The discussions contract (2026-12-10): public posts and comments about a subject, from platforms whose terms allow it
 * through their official access (an open API, or our own account with the platform's agreement). Research uses it to
 * hear what real people say before simulated people are written.
 *
 * Adapters return what was said, a link to it, when, and the kind of place it was said in. Never who said it: no
 * usernames, handles, names, photos or profile links are kept, and the place is a business-facing kind ("forum",
 * "video comments"), never the platform or provider name.
 */

import type { CallOpts, Metered } from "./common";
import type { Sync } from "./data";

/** The kinds of place a post can come from, as businesses see them. */
export const DISCUSSION_PLACES = ["forum", "q_and_a", "video_comments", "social", "community"] as const;
/** One place public discussion can come from (each behind its own official access). */
export type Place = (typeof DISCUSSION_PLACES)[number];
/** Business-facing words for each place. */
export const PLACE_LABELS: Record<Place, string> = { forum: "forums", q_and_a: "Q&A sites", video_comments: "video comments", social: "social posts", community: "communities" };

/** What to look for: a short query (never the brief itself), and the country and language to look in when the platform can. */
export type DiscussionAsk = { query: string; country: string | null; language: string | null; limit: number };
/** One public post or comment. text is plain text (no HTML), at most 600 characters. */
export type DiscussionPost = { place: Place; text: string; url: string; publishedAt: string | null; language: string | null };

/** Public discussion from one platform. */
export interface DiscussionProvider {
  searchPosts(ask: DiscussionAsk, o: CallOpts): Promise<Metered<DiscussionPost[]>>;
  /** Checks access without spending anything and says what it found. */
  sync(o: CallOpts): Promise<Sync>;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", "#39": "'", "#x27": "'", "#x2F": "/", nbsp: " " };
/**
 * Untrusted post text made plain: tags and entities gone, mentions and links removed (they can name people), control
 * characters out, whitespace collapsed, cut to 600 characters.
 */
export function plainPost(s: unknown): string {
  return String(s ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => ENTITIES[e.toLowerCase()] ?? (e.startsWith("#x") ? String.fromCodePoint(parseInt(e.slice(2), 16) || 32) : e.startsWith("#") ? String.fromCodePoint(Number(e.slice(1)) || 32) : m))
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, " ")
    .replace(/(^|\s)(?:@|u\/)[\w.-]{2,}/g, "$1")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, " ")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\s+/g, " ").trim().slice(0, 600).trim();
}
/** A date as YYYY-MM-DD, or null. */
export const dayOf = (v: unknown): string | null => {
  const d = typeof v === "number" ? new Date(v * 1000) : typeof v === "string" ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : null;
};
