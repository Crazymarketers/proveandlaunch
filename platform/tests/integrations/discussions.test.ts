import { describe, it, expect, beforeEach } from "vitest";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { blueskyAdapter, hackerNewsAdapter, redditAdapter, xAdapter, youTubeAdapter } from "@/platform/integrations/adapters/discussions";
import { plainPost, dayOf, PLACE_LABELS, DISCUSSION_PLACES } from "@/platform/integrations/ports";
import { ProviderError } from "@/platform/integrations/errors";

/**
 * Public discussion adapters (2026-12-10): recorded answers in the shape of each platform's API reference, no network.
 * Checks the mapping (place, plain text, rebuilt link, date), that nothing about the author survives, that country and
 * language reach the platform when it can use them, and that refusals become the runtime's error kinds.
 */

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
type Call = { url: URL; method: string; headers: Record<string, string>; body: string | undefined };
let calls: Call[] = [];
let replies: Reply[] = [];
const http: Http = async (url, init) => {
  calls.push({ url: new URL(url), method: init.method, headers: init.headers, body: init.body });
  const r = replies.shift() ?? { status: 200, body: {} };
  const h = new Headers(r.headers ?? {});
  return { status: r.status, headers: { get: (k: string) => h.get(k) }, text: async () => JSON.stringify(r.body ?? {}) } as never;
};
const o = { signal: new AbortController().signal };
const ask = { query: "dental booking software", country: "GB", language: "en", limit: 10 };
const key = (k: string) => ({ apiKey: async () => k, http });
beforeEach(() => { calls = []; replies = []; });

describe("plainPost and dayOf", () => {
  it("strips tags, entities, links, mentions and emails", () => {
    expect(plainPost("<p>Love it &amp; so does @sarah_k. See https://x.y/z or mail bob@example.com u/someone</p>")).toBe("Love it & so does See or mail");
  });
  it("keeps ordinary words that start with u", () => {
    expect(plainPost("useful update")).toBe("useful update");
  });
  it("caps at 600 characters", () => expect(plainPost("a".repeat(900)).length).toBe(600));
  it("reads unix seconds and ISO dates", () => {
    expect(dayOf(1733800000)).toBe("2024-12-10");
    expect(dayOf("2026-11-03T10:00:00Z")).toBe("2026-11-03");
    expect(dayOf("nope")).toBeNull();
  });
  it("labels every place in business words, never a platform", () => {
    for (const p of DISCUSSION_PLACES) expect(PLACE_LABELS[p]).not.toMatch(/reddit|youtube|bluesky|hacker|twitter|\bx\b/i);
  });
});

describe("Hacker News", () => {
  it("maps stories and comments to forum posts with rebuilt links and no author", async () => {
    replies = [{ status: 200, body: { hits: [
      { objectID: "4001", author: "pg_fan", title: "Ask: best dental booking software?", story_text: "We tried three, all were slow to set up", created_at: "2026-11-01T00:00:00Z" },
      { objectID: "4002", author: "x", comment_text: "short", created_at: "2026-11-02T00:00:00Z" },
      { objectID: "bad id", author: "y", comment_text: "This one has a broken id so it is dropped", created_at: "2026-11-02T00:00:00Z" },
    ] } }];
    const r = await hackerNewsAdapter(key("")).searchPosts(ask, o);
    expect(r.value).toHaveLength(1);
    expect(r.value[0]).toMatchObject({ place: "forum", url: "https://news.ycombinator.com/item?id=4001", publishedAt: "2026-11-01" });
    expect(JSON.stringify(r.value)).not.toContain("pg_fan");
    expect(calls[0].url.host).toBe("hn.algolia.com");
  });
});

describe("YouTube", () => {
  it("searches in the business's country and language, then reads top comments", async () => {
    replies = [
      { status: 200, body: { items: [{ id: { videoId: "abcDEF12345" } }] } },
      { status: 200, body: { items: [{ snippet: { topLevelComment: { id: "UgxCommentId1", snippet: { textOriginal: "Booking took two clicks, patients love it", authorDisplayName: "Dr Jane", authorChannelUrl: "http://youtube.com/@jane", publishedAt: "2026-10-10T00:00:00Z" } } } }] } },
    ];
    const r = await youTubeAdapter(key("yt-key")).searchPosts(ask, o);
    expect(calls[0].url.searchParams.get("regionCode")).toBe("GB");
    expect(calls[0].url.searchParams.get("relevanceLanguage")).toBe("en");
    expect(r.value[0]).toMatchObject({ place: "video_comments", url: "https://www.youtube.com/watch?v=abcDEF12345&lc=UgxCommentId1", language: "en" });
    expect(JSON.stringify(r.value)).not.toMatch(/Jane|@jane/);
    expect(r.units).toBe(101);
  });
  it("skips a video with comments turned off but stops on a refused key", async () => {
    replies = [{ status: 200, body: { items: [{ id: { videoId: "abcDEF12345" } }, { id: { videoId: "zzzDEF12345" } }] } }, { status: 400 }, { status: 403 }];
    await expect(youTubeAdapter(key("yt")).searchPosts(ask, o)).rejects.toMatchObject({ kind: "auth" });
  });
  it("leaves out a country or language that isn't a plain code", async () => {
    replies = [{ status: 200, body: { items: [] } }];
    await youTubeAdapter(key("yt")).searchPosts({ ...ask, country: "Great Britain'", language: "english" }, o);
    expect(calls[0].url.searchParams.has("regionCode")).toBe(false);
    expect(calls[0].url.searchParams.has("relevanceLanguage")).toBe(false);
  });
});

describe("Bluesky", () => {
  it("signs in with handle and app password, filters by language, keeps no handle", async () => {
    replies = [
      { status: 200, body: { accessJwt: "jwt" } },
      { status: 200, body: { posts: [{ uri: "at://did:plc:abc123xyz/app.bsky.feed.post/3kxyzabc12", author: { handle: "jane.bsky.social", displayName: "Jane" }, record: { text: "Switched clinics' booking tool, setup was painful", createdAt: "2026-12-01T00:00:00Z", langs: ["en"] } }] } },
    ];
    const r = await blueskyAdapter(key("jane.bsky.social:app-pass")).searchPosts(ask, o);
    expect(JSON.parse(calls[0].body!)).toEqual({ identifier: "jane.bsky.social", password: "app-pass" });
    expect(calls[1].url.searchParams.get("lang")).toBe("en");
    expect(r.value[0]).toMatchObject({ place: "social", url: "https://bsky.app/profile/did:plc:abc123xyz/post/3kxyzabc12", language: "en" });
    expect(JSON.stringify(r.value)).not.toMatch(/jane\.bsky|Jane/);
  });
  it("refuses a key without a colon as an auth problem", async () => {
    await expect(blueskyAdapter(key("no-colon")).searchPosts(ask, o)).rejects.toBeInstanceOf(ProviderError);
  });
});

describe("Reddit", () => {
  it("uses application-only OAuth and drops adult posts and odd permalinks", async () => {
    replies = [
      { status: 200, body: { access_token: "tok" } },
      { status: 200, body: { data: { children: [
        { data: { title: "Which booking app for a small practice?", selftext: "We are in Leeds", author: "leeds_dentist", permalink: "/r/Dentistry/comments/abc123/which_booking_app/", created_utc: 1764000000 } },
        { data: { title: "Adult thread that should never be kept", selftext: "", permalink: "/r/x/comments/def456/t/", over_18: true } },
        { data: { title: "Bad permalink that should be dropped", permalink: "https://evil.example/r/x" } },
      ] } } },
    ];
    const r = await redditAdapter(key("cid:secret")).searchPosts(ask, o);
    expect(calls[0].headers.authorization).toBe(`Basic ${btoa("cid:secret")}`);
    expect(calls[1].headers.authorization).toBe("Bearer tok");
    expect(r.value).toHaveLength(1);
    expect(r.value[0]).toMatchObject({ place: "community", url: "https://www.reddit.com/r/Dentistry/comments/abc123/which_booking_app/" });
    expect(JSON.stringify(r.value)).not.toContain("leeds_dentist");
  });
  it("turns 429 into rate limited with the wait", async () => {
    replies = [{ status: 429, headers: { "retry-after": "7" } }];
    await expect(redditAdapter(key("a:b")).searchPosts(ask, o)).rejects.toMatchObject({ kind: "rate_limited" });
  });
});

describe("X", () => {
  it("asks for the language, leaves out reposts and keeps only the post id", async () => {
    replies = [{ status: 200, body: { data: [{ id: "1800000000000000001", text: "@clinic your booking page keeps timing out", author_id: "999", lang: "en", created_at: "2026-12-02T00:00:00Z" }] } }];
    const r = await xAdapter(key("bearer")).searchPosts(ask, o);
    expect(calls[0].url.searchParams.get("query")).toBe("dental booking software -is:retweet lang:en");
    expect(r.value[0]).toMatchObject({ place: "social", url: "https://x.com/i/web/status/1800000000000000001", text: "your booking page keeps timing out" });
    expect(JSON.stringify(r.value)).not.toContain("999");
  });
  it("server errors are retried by the runtime, not swallowed", async () => {
    replies = [{ status: 503 }];
    await expect(xAdapter(key("b")).searchPosts(ask, o)).rejects.toMatchObject({ kind: "server" });
  });
});
