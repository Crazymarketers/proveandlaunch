import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { data as Data } from "@/platform/integrations";
import type { Http } from "@/platform/integrations/adapters/apollo";
import * as C from "@/platform/admin/commands";
import { setLiveHttp } from "@/platform/integrations/live";
import { setRuntimeClock } from "@/platform/integrations/runtime";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

/**
 * The discussions facade: every switched-on platform that may serve the business is asked, answers are merged without
 * repeats, a failing platform is skipped (and counted), Reddit only serves businesses on REDDIT_TENANTS, and nothing
 * the facade returns names a platform.
 */

const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const meta = { ip: "203.0.113.12", userAgent: "vitest" };
const FLAGS = ["HACKERNEWS_ADAPTER", "REDDIT_ADAPTER", "REDDIT_TENANTS", "YOUTUBE_ADAPTER", "BLUESKY_ADAPTER", "X_ADAPTER"] as const;
const saved = Object.fromEntries(FLAGS.map((f) => [f, process.env[f]]));
let hosts: string[] = [];
let hnFails = false;
const http: Http = async (url) => {
  const u = new URL(url);
  hosts.push(u.host);
  const reply = (status: number, body: unknown) => ({ status, headers: { get: () => null }, text: async () => JSON.stringify(body) }) as never;
  if (u.host === "hn.algolia.com") return hnFails ? reply(503, {}) : reply(200, { hits: [
    { objectID: "1", title: "Booking software for clinics keeps double booking", created_at: "2026-11-01T00:00:00Z" },
    { objectID: "1", title: "Booking software for clinics keeps double booking", created_at: "2026-11-01T00:00:00Z" },
  ] });
  if (u.host === "www.reddit.com") return reply(200, { access_token: "tok" });
  if (u.host === "oauth.reddit.com") return reply(200, { data: { children: [{ data: { title: "Small practice here, our booking tool is great value", permalink: "/r/dentistry/comments/abc123/x/", created_utc: 1764000000 } }] } });
  return reply(404, {});
};
let mine: string, other: string, owner: Actor, otherOwner: Actor;
const asks = [{ query: "clinic booking software", country: "GB", language: "en", limit: 10 }];
const ask = (a: Actor) => withTenant({ userId: a.userId, tenantId: a.tenantId!, role: "owner" }, (q) => Data.discussions(q, asks));

beforeAll(async () => {
  mine = await makeTenant(`Listen Own ${randomUUID().slice(0, 4)}`);
  other = await makeTenant(`Listen Other ${randomUUID().slice(0, 4)}`);
  owner = { userId: await makeUser(mine, "owner"), tenantId: mine, role: "owner" };
  otherOwner = { userId: await makeUser(other, "owner"), tenantId: other, role: "owner" };
  const admin: Actor = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  setLiveHttp(http);
  setRuntimeClock({ sleep: async () => {} });
  process.env.REDDIT_ADAPTER = "live";
  const r = await C.setProviderKey(admin, meta, { key: "reddit", secret: "client-id-123:secret-abcdefghijkl", reason: "Discussions test" });
  if (!r.ok) throw new Error(r.error);
});
afterAll(() => {
  for (const f of FLAGS) { if (saved[f] === undefined) delete process.env[f]; else process.env[f] = saved[f]; }
  setLiveHttp();
  setRuntimeClock();
});
beforeEach(async () => {
  hosts = []; hnFails = false;
  process.env.HACKERNEWS_ADAPTER = "live";
  process.env.REDDIT_ADAPTER = "live";
  process.env.REDDIT_TENANTS = mine;
  for (const f of ["YOUTUBE_ADAPTER", "BLUESKY_ADAPTER", "X_ADAPTER"]) process.env[f] = "off";
  await db(`update integrations.provider_state set breaker = 'closed', failures = 0, opened_at = null, window_start = now(), window_count = 0, throttled_until = null
    where provider_id in (select id from integrations.providers where key in ('hackernews','reddit'))`);
  await db("update integrations.providers set status = 'connected', last_error = null, paused = false where key in ('hackernews','reddit')");
});

describe("Discussions facade", () => {
  it("asks every allowed platform and merges answers without repeats", async () => {
    const r = await ask(owner);
    expect(r.platforms).toBe(2);
    expect(r.failed).toBe(0);
    expect(r.posts.map((p) => p.place).sort()).toEqual(["community", "forum"]);
  });

  it("only serves Reddit to businesses on its list", async () => {
    const r = await ask(otherOwner);
    expect(r.platforms).toBe(1);
    expect(hosts).not.toContain("oauth.reddit.com");
    expect(r.posts.every((p) => p.place === "forum")).toBe(true);
  });

  it("skips a failing platform and counts it", async () => {
    hnFails = true;
    const r = await ask(owner);
    expect(r.failed).toBe(1);
    expect(r.posts.map((p) => p.place)).toEqual(["community"]);
  });

  it("says when nothing is switched on, and asks no one", async () => {
    process.env.HACKERNEWS_ADAPTER = "off"; process.env.REDDIT_ADAPTER = "off";
    expect(await withTenant({ userId: owner.userId, tenantId: mine, role: "owner" }, (q) => Data.discussionsOn(q))).toBe(false);
    const r = await ask(owner);
    expect(r).toEqual({ posts: [], platforms: 0, failed: 0 });
    expect(hosts).toEqual([]);
  });

  it("returns places, never platform names", async () => {
    const text = JSON.stringify(await ask(owner)).toLowerCase();
    for (const name of ["hacker news", "hackernews", "reddit\"", "algolia"]) expect(text).not.toContain(name);
  });

  it("refuses without a business context", async () => {
    await expect(withPlatform(PLATFORM_ACTOR, (q) => Data.discussions(q, asks))).rejects.toThrow(/business context/);
  });
});
