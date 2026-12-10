import "server-only";
import { ProviderError } from "../errors";
import { dayOf, plainPost, type DiscussionAsk, type DiscussionPost, type DiscussionProvider, type Metered, type Sync } from "../ports";
import type { Http, HttpResponse } from "./apollo";

/**
 * Public discussion adapters (2026-12-10), one per platform, each through the platform's official access only:
 *
 *  - Hacker News  GET hn.algolia.com/api/v1/search            open API, no key. Stories and comments.
 *  - YouTube      GET googleapis.com/youtube/v3/search        API key (console). Videos for the query in the country and
 *                 GET .../commentThreads                      language, then their top comments. Quota: search 100 units,
 *                                                             comments 1 unit each, of 10,000 a day. Raw comments are kept
 *                                                             at most 30 days (YouTube API Services policies).
 *  - Bluesky      POST bsky.social/xrpc/com.atproto.server.createSession, GET .../app.bsky.feed.searchPosts
 *                                                             handle + app password (console). Language filter.
 *  - Reddit       POST reddit.com/api/v1/access_token (application-only), GET oauth.reddit.com/search
 *                                                             client id + secret (console), only once Reddit's commercial
 *                                                             Data API agreement is signed; REDDIT_TENANTS limits who it serves.
 *  - X            GET api.x.com/2/tweets/search/recent         bearer token of a paid X API plan (console). Language filter.
 *
 * Every answer is untrusted: text is made plain (plainPost removes tags, links, mentions and emails), nothing about the
 * author is kept, and links are rebuilt from ids on the platform's own host. Platform names never leave this module;
 * posts carry a business-facing place instead.
 */

type Deps = { apiKey: () => Promise<string>; http?: Http };
const UA = "ProveAndLaunchResearch/1.0 (+https://proveandlaunch.com)";
const MAX = 25;

async function call(h: Http, url: string, init: { method?: string; headers?: Record<string, string>; body?: string; signal: AbortSignal }): Promise<unknown> {
  let r: HttpResponse;
  try { r = await h(url, { method: init.method ?? "GET", headers: { accept: "application/json", "user-agent": UA, ...(init.headers ?? {}) }, body: init.body, signal: init.signal }); }
  catch (e) { throw new ProviderError("network", e instanceof Error ? e.message.slice(0, 200) : "Network error"); }
  if (r.status === 401 || r.status === 403) throw new ProviderError("auth", `Refused (${r.status})`);
  if (r.status === 429) { const s = Number(r.headers.get("retry-after")); throw new ProviderError("rate_limited", "Too many requests", Number.isFinite(s) && s > 0 ? s * 1000 : undefined); }
  if (r.status >= 500) throw new ProviderError("server", `Server error (${r.status})`);
  if (r.status >= 400) throw new ProviderError("bad_request", `Bad request (${r.status})`);
  try { return JSON.parse(await r.text()) as unknown; } catch { throw new ProviderError("server", "Not JSON"); }
}
const q = (s: string) => encodeURIComponent(s.slice(0, 120));
const limit = (a: DiscussionAsk) => Math.max(1, Math.min(MAX, Math.floor(a.limit) || 10));
const lang = (a: DiscussionAsk) => (a.language && /^[a-z]{2}$/.test(a.language) ? a.language : null);
const country = (a: DiscussionAsk) => (a.country && /^[A-Z]{2}$/.test(a.country) ? a.country : null);
const keep = (p: DiscussionPost): boolean => p.text.length >= 15;
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const idOk = (v: unknown, re: RegExp) => (typeof v === "string" || typeof v === "number") && re.test(String(v)) ? String(v) : null;
const ok: Sync = { balance: null, balanceLabel: "Access works", rateLimitPct: null };

/** Hacker News (open API, no key): stories and comments. */
export function hackerNewsAdapter(d: Deps): DiscussionProvider {
  const h = d.http ?? (fetch as unknown as Http);
  return {
    async searchPosts(a, o): Promise<Metered<DiscussionPost[]>> {
      const j = obj(await call(h, `https://hn.algolia.com/api/v1/search?query=${q(a.query)}&tags=(story,comment)&hitsPerPage=${limit(a)}`, { signal: o.signal }));
      const posts = arr(j.hits).flatMap((x) => {
        const r = obj(x), id = idOk(r.objectID, /^\d{1,12}$/);
        if (!id) return [];
        const text = plainPost(r.comment_text || [r.title, r.story_text].filter(Boolean).join(". "));
        return [{ place: "forum" as const, text, url: `https://news.ycombinator.com/item?id=${id}`, publishedAt: dayOf(r.created_at), language: null }];
      }).filter(keep);
      return { value: posts, units: 0 };
    },
    async sync(o) { await call(h, "https://hn.algolia.com/api/v1/search?query=test&hitsPerPage=1", { signal: o.signal }); return ok; },
  };
}

/** YouTube (API key): videos for the query in the country and language, then their top comments. */
export function youTubeAdapter(d: Deps): DiscussionProvider {
  const h = d.http ?? (fetch as unknown as Http);
  const base = "https://www.googleapis.com/youtube/v3";
  return {
    async searchPosts(a, o) {
      const key = encodeURIComponent(await d.apiKey());
      const where = `${country(a) ? `&regionCode=${country(a)}` : ""}${lang(a) ? `&relevanceLanguage=${lang(a)}` : ""}`;
      const s = obj(await call(h, `${base}/search?part=snippet&type=video&maxResults=3&q=${q(a.query)}${where}&key=${key}`, { signal: o.signal }));
      const videos = arr(s.items).map((x) => idOk(obj(obj(x).id).videoId, /^[\w-]{6,20}$/)).filter((x): x is string => !!x);
      let units = 100;
      const posts: DiscussionPost[] = [];
      const per = Math.max(5, Math.ceil(limit(a) / Math.max(1, videos.length)));
      for (const v of videos) {
        let c: Record<string, unknown>;
        try { c = obj(await call(h, `${base}/commentThreads?part=snippet&videoId=${v}&maxResults=${per}&order=relevance&textFormat=plainText&key=${key}`, { signal: o.signal })); }
        catch (e) { if (e instanceof ProviderError && e.kind === "auth") throw e; continue; } // comments turned off on that video
        units += 1;
        for (const t of arr(c.items)) {
          const top = obj(obj(obj(t).snippet).topLevelComment), sn = obj(top.snippet), cid = idOk(top.id, /^[\w-]{6,60}$/);
          posts.push({ place: "video_comments", text: plainPost(sn.textOriginal ?? sn.textDisplay), url: `https://www.youtube.com/watch?v=${v}${cid ? `&lc=${cid}` : ""}`,
            publishedAt: dayOf(sn.publishedAt), language: lang(a) });
        }
      }
      return { value: posts.filter(keep).slice(0, limit(a)), units };
    },
    async sync(o) { await call(h, `${base}/i18nRegions?part=snippet&hl=en&key=${encodeURIComponent(await d.apiKey())}`, { signal: o.signal }); return ok; },
  };
}

/** "handle:app-password" or "client-id:secret" → its two parts. */
function pair(secret: string, what: string): [string, string] {
  const i = secret.indexOf(":");
  if (i < 1 || i === secret.length - 1) throw new ProviderError("auth", `The key should be ${what}, joined by a colon`);
  return [secret.slice(0, i).trim(), secret.slice(i + 1).trim()];
}

/** Bluesky (handle + app password): public posts, filtered by language. */
export function blueskyAdapter(d: Deps): DiscussionProvider {
  const h = d.http ?? (fetch as unknown as Http);
  const host = "https://bsky.social/xrpc";
  const session = async (signal: AbortSignal) => {
    const [identifier, password] = pair(await d.apiKey(), "your Bluesky handle and an app password");
    const j = obj(await call(h, `${host}/com.atproto.server.createSession`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identifier, password }), signal }));
    if (typeof j.accessJwt !== "string") throw new ProviderError("auth", "No session");
    return j.accessJwt;
  };
  return {
    async searchPosts(a, o) {
      const jwt = await session(o.signal);
      const j = obj(await call(h, `${host}/app.bsky.feed.searchPosts?q=${q(a.query)}&limit=${limit(a)}&sort=top${lang(a) ? `&lang=${lang(a)}` : ""}`, { headers: { authorization: `Bearer ${jwt}` }, signal: o.signal }));
      const posts = arr(j.posts).flatMap((x) => {
        const p = obj(x), rec = obj(p.record);
        const m = /^at:\/\/(did:[a-z]+:[\w.:%-]{4,100})\/app\.bsky\.feed\.post\/([\w]{6,20})$/.exec(String(p.uri ?? ""));
        if (!m) return [];
        return [{ place: "social" as const, text: plainPost(rec.text), url: `https://bsky.app/profile/${m[1]}/post/${m[2]}`, publishedAt: dayOf(rec.createdAt),
          language: idOk(arr(rec.langs)[0], /^[a-z]{2}$/) }];
      }).filter(keep);
      return { value: posts, units: 0 };
    },
    async sync(o) { await session(o.signal); return ok; },
  };
}

/** Reddit (application-only OAuth, commercial Data API agreement): posts for the query. */
export function redditAdapter(d: Deps): DiscussionProvider {
  const h = d.http ?? (fetch as unknown as Http);
  const token = async (signal: AbortSignal) => {
    const [id, secret] = pair(await d.apiKey(), "the Reddit app's client id and secret");
    const j = obj(await call(h, "https://www.reddit.com/api/v1/access_token", { method: "POST", signal, body: "grant_type=client_credentials",
      headers: { authorization: `Basic ${btoa(`${id}:${secret}`)}`, "content-type": "application/x-www-form-urlencoded" } }));
    if (typeof j.access_token !== "string") throw new ProviderError("auth", "No token");
    return j.access_token;
  };
  return {
    async searchPosts(a, o) {
      const t = await token(o.signal);
      const j = obj(await call(h, `https://oauth.reddit.com/search?q=${q(a.query)}&limit=${limit(a)}&sort=relevance&t=year&type=link&raw_json=1`, { headers: { authorization: `Bearer ${t}` }, signal: o.signal }));
      const posts = arr(obj(j.data).children).flatMap((x) => {
        const r = obj(obj(x).data);
        const link = /^\/r\/[\w]{2,30}\/comments\/[a-z0-9]{3,12}\/[\w-]{0,120}\/?$/.exec(String(r.permalink ?? ""));
        if (!link || r.over_18 === true) return [];
        return [{ place: "community" as const, text: plainPost([r.title, r.selftext].filter(Boolean).join(". ")), url: `https://www.reddit.com${link[0]}`, publishedAt: dayOf(r.created_utc), language: null }];
      }).filter(keep);
      return { value: posts, units: 1 };
    },
    async sync(o) { await token(o.signal); return ok; },
  };
}

/** X (paid API plan, bearer token): recent public posts, filtered by language, no reposts. */
export function xAdapter(d: Deps): DiscussionProvider {
  const h = d.http ?? (fetch as unknown as Http);
  return {
    async searchPosts(a, o) {
      const query = `${a.query.slice(0, 100)} -is:retweet${lang(a) ? ` lang:${lang(a)}` : ""}`;
      const j = obj(await call(h, `https://api.x.com/2/tweets/search/recent?query=${encodeURIComponent(query)}&max_results=${Math.max(10, limit(a))}&tweet.fields=created_at,lang`,
        { headers: { authorization: `Bearer ${await d.apiKey()}` }, signal: o.signal }));
      const posts = arr(j.data).flatMap((x) => {
        const t = obj(x), id = idOk(t.id, /^\d{5,25}$/);
        return id ? [{ place: "social" as const, text: plainPost(t.text), url: `https://x.com/i/web/status/${id}`, publishedAt: dayOf(t.created_at), language: idOk(t.lang, /^[a-z]{2}$/) }] : [];
      }).filter(keep);
      return { value: posts, units: posts.length };
    },
    async sync(o) { await call(h, "https://api.x.com/2/tweets/search/recent?query=test&max_results=10", { headers: { authorization: `Bearer ${await d.apiKey()}` }, signal: o.signal }); return ok; },
  };
}
