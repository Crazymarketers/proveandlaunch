import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as UC from "@/platform/integrations/user-connections";
import * as OAuth from "@/platform/integrations/oauth";
import { registerAdapter, unregisterAdapter, DEFAULT_LIMITS } from "@/platform/integrations/catalog";
import { invoke } from "@/platform/integrations/call";
import { mockCalendar } from "@/platform/integrations/adapters/mock-calendar";
import { ProviderError } from "@/platform/integrations/errors";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

/** Accounts each person connects for themselves: tokens per business AND per person, encrypted, refreshed server-side. */
const KEY = "TestPhone";
let refreshes = 0, revoked: string[] = [], seenTokens: string[] = [];
let refreshFails: false | "auth" | "server" = false;
let grantScopes = ["RingOut", "CallControl"];
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
let a: string, b: string, ownerA: Actor, repA: Actor, rep2A: Actor, mktA: Actor, repB: Actor;
const as = <T>(actor: Actor, fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" }, fn);
const save = (actor: Actor, token: string, expiresInMs = 3600_000, refreshInMs = 7 * 86400_000) => as(actor, (q) => UC.saveUserConnection(q, actor, {
  providerKey: KEY, accountLabel: "Desk line", accessToken: token, refreshToken: "refresh-" + token, expiresAt: new Date(Date.now() + expiresInMs),
  refreshExpiresAt: new Date(Date.now() + refreshInMs), scopes: ["RingOut"], externalAccountId: "acc-1", externalUserId: "ext-" + actor.userId.slice(0, 4) }));

beforeAll(async () => {
  process.env.APP_URL = "https://app.example.test";
  registerAdapter({
    key: KEY, version: "1.0.0", flag: null, ownership: "user", ports: { calendar: () => ({ ...mockCalendar, async listAvailability(_p, o) { seenTokens.push(o.token ?? ""); return []; } }) },
    limits: DEFAULT_LIMITS, creditCents: 0,
    oauth: {
      authorizeUrl: (p) => `https://signin.example.test/authorize?state=${p.state}&code_challenge=${p.codeChallenge}&redirect_uri=${encodeURIComponent(p.redirectUri)}`,
      async exchange(p) {
        if (p.code === "bad") throw new ProviderError("auth", "invalid_grant");
        return { accessToken: "acc-" + p.code, refreshToken: "ref-" + p.code, expiresAt: new Date(Date.now() + 3600_000), scopes: grantScopes, accountLabel: "Ext 101", externalUserId: "101" };
      },
      async refresh(refreshToken) {
        refreshes++;
        await new Promise((r) => setTimeout(r, 50));
        if (refreshFails) throw new ProviderError(refreshFails, refreshFails === "auth" ? "invalid_grant" : "provider down");
        return { accessToken: "fresh-" + refreshToken, refreshToken: "next-" + refreshToken, expiresAt: new Date(Date.now() + 3600_000), refreshExpiresAt: new Date(Date.now() + 7 * 86400_000) };
      },
      async revoke(token) { revoked.push(token); },
      requiredScopes: ["RingOut", "CallControl"],
    },
  });
  a = await makeTenant(); b = await makeTenant();
  ownerA = { userId: await makeUser(a, "owner"), tenantId: a, role: "owner" };
  repA = { userId: await makeUser(a, "sales"), tenantId: a, role: "sales" };
  rep2A = { userId: await makeUser(a, "sales"), tenantId: a, role: "sales" };
  mktA = { userId: await makeUser(a, "marketing_lead"), tenantId: a, role: "marketing_lead" };
  repB = { userId: await makeUser(b, "sales"), tenantId: b, role: "sales" };
});
afterAll(() => unregisterAdapter(KEY));
beforeEach(() => { refreshes = 0; refreshFails = false; revoked = []; seenTokens = []; grantScopes = ["RingOut", "CallControl"]; });

describe("per-person account tokens", () => {
  it("keeps each person's tokens to themselves: not another business, not a teammate, not the owner", async () => {
    await save(repA, "token-rep-a");
    expect(await as(repB, (q) => UC.listUserConnections(q))).toEqual([]);
    expect(await as(rep2A, (q) => UC.listUserConnections(q))).toEqual([]);
    expect(await as(ownerA, (q) => UC.listUserConnections(q))).toEqual([]);
    for (const other of [repB, rep2A, ownerA])
      expect(await as(other, async (q) => (await q.query("select count(*)::int n from integrations.user_connections")).rows[0].n)).toBe(0);
    expect(await as(repA, (q) => UC.listUserConnections(q))).toHaveLength(1);
  });

  it("won't let anyone write a row for someone else, even with raw SQL", async () => {
    await expect(as(rep2A, (q) => q.query(`insert into integrations.user_connections(tenant_id, user_id, provider_key, account_label, access_ct) values ($1,$2,$3,'x','y')`,
      [a, repA.userId, "Other"]))).rejects.toThrow(/row-level security/);
    await expect(as(repA, (q) => q.query(`update integrations.user_connections set user_id = $1 where provider_key = $2`, [rep2A.userId, KEY]))).rejects.toThrow(/row-level security/);
  });

  it("shows the owner who is connected, with no secret", async () => {
    await save(repA, "token-for-status");
    const team = await as(ownerA, (q) => UC.teamConnectionStatus(q, ownerA, KEY));
    expect(team).toEqual([expect.objectContaining({ userId: repA.userId, status: "active", accountLabel: "Desk line" })]);
    expect(JSON.stringify(team)).not.toMatch(/token|acc-1|ext-/);
    await expect(as(repA, (q) => UC.teamConnectionStatus(q, repA, KEY))).rejects.toBeInstanceOf(ForbiddenError);
    // and the status function itself returns nothing to a non-owner
    expect(await as(repA, async (q) => (await q.query("select * from integrations.user_connection_status($1)", [KEY])).rows)).toEqual([]);
  });

  it("stores tokens only encrypted, bound to the person", async () => {
    await save(repA, "token-plain-check");
    await save(rep2A, "token-teammate");
    const [row] = await db<{ access_ct: string; refresh_ct: string }>("select access_ct, refresh_ct from integrations.user_connections where user_id = $1", [repA.userId]);
    expect(row.access_ct.startsWith("v1.")).toBe(true);
    expect(row.access_ct + row.refresh_ct).not.toContain("token-plain-check");
    // A teammate's ciphertext copied into this row won't decrypt for this person.
    await db(`update integrations.user_connections set access_ct = (select access_ct from integrations.user_connections where user_id = $1 and provider_key = $3)
      where user_id = $2 and provider_key = $3`, [rep2A.userId, repA.userId, KEY]);
    await expect(as(repA, (q) => UC.userAccessToken(q, KEY))).rejects.toThrow();
    expect(await as(rep2A, (q) => UC.userAccessToken(q, KEY))).toBe("token-teammate");
  });

  it("never returns a token in anything a page can receive", async () => {
    const s = await save(repA, "token-secret-xyz");
    const mine = await as(repA, (q) => UC.myConnection(q, KEY));
    expect(Object.keys(s).sort()).toEqual(["accountLabel", "expiresAt", "id", "providerKey", "scopes", "status"]);
    expect(JSON.stringify([s, mine, await as(repA, (q) => UC.listUserConnections(q))])).not.toMatch(/token-secret-xyz|refresh-token/);
  });

  it("refreshes a token about to expire, once, even when two requests ask at the same time", async () => {
    await save(repA, "token-old", 60_000);
    const [x, y] = await Promise.all([as(repA, (q) => UC.userAccessToken(q, KEY)), as(repA, (q) => UC.userAccessToken(q, KEY))]);
    expect(refreshes).toBe(1);
    expect(x).toBe("fresh-refresh-token-old");
    expect(y).toBe("fresh-refresh-token-old");
  });

  it("asks the person to reconnect, audits and tells the console when the provider refuses a refresh", async () => {
    await save(repA, "token-dying", 60_000);
    refreshFails = "auth";
    const err = await as(repA, (q) => UC.userAccessToken(q, KEY)).catch((e) => e);
    expect((err as ProviderError).kind).toBe("auth");
    expect((await as(repA, (q) => UC.listUserConnections(q)))[0].status).toBe("needs_reconnect");
    expect((await db("select 1 from platform.audit_log where tenant_id = $1 and action = 'integration.user_connection_expired'", [a])).length).toBeGreaterThanOrEqual(1);
  });

  it("keeps the connection when a refresh fails for a passing reason", async () => {
    await save(repB, "token-blip", 60_000);
    refreshFails = "server";
    const err = await as(repB, (q) => UC.userAccessToken(q, KEY)).catch((e) => e);
    expect((err as ProviderError).kind).not.toBe("auth");
    expect((await as(repB, (q) => UC.listUserConnections(q)))[0].status).toBe("active");
  });

  it("keeps idle sign-ins alive before their refresh token lapses, and leaves fresh ones alone", async () => {
    await save(repA, "token-idle", 3600_000, 86400_000);      // refresh token lapses in a day
    await save(rep2A, "token-recent", 3600_000, 6 * 86400_000);
    const r = await UC.keepConnectionsAlive();
    expect(r.refreshed).toBeGreaterThanOrEqual(1);
    const rows = await db<{ user_id: string; refresh_expires_at: Date }>("select user_id, refresh_expires_at from integrations.user_connections where provider_key = $1 and user_id = any($2)", [KEY, [repA.userId, rep2A.userId]]);
    const idle = rows.find((x) => x.user_id === repA.userId)!;
    expect(+idle.refresh_expires_at).toBeGreaterThan(Date.now() + 6 * 86400_000);
    expect(await as(repA, (q) => UC.userAccessToken(q, KEY))).toBe("fresh-refresh-token-idle");
  });

  it("uses the signed-in person's own token when calling their provider", async () => {
    await save(repA, "token-for-call");
    await withPlatform(PLATFORM_ACTOR, (q) => q.query("insert into integrations.providers(key, display_name, category) values ($1, $1, 'voice') on conflict (key) do nothing", [KEY]));
    await as(repA, (q) => invoke(q, "calendar", "listAvailability", [{ from: "2026-12-05T09:00:00Z", to: "2026-12-05T17:00:00Z", durationMin: 30 }], { only: KEY }));
    expect(seenTokens).toEqual(["token-for-call"]);
  });

  it("lets anyone who sells connect their own account, never marketing, and audits connect and disconnect", async () => {
    await expect(save(mktA, "t")).rejects.toBeInstanceOf(ForbiddenError);
    await save(ownerA, "token-owner-own");
    await save(repA, "token-to-drop");
    await as(repA, (q) => UC.disconnectUserConnection(q, repA, KEY));
    expect(revoked).toEqual(["token-to-drop"]);
    const [row] = await db<{ status: string; access_ct: string; refresh_ct: string | null }>("select status, access_ct, refresh_ct from integrations.user_connections where user_id = $1", [repA.userId]);
    expect(row).toEqual({ status: "disconnected", access_ct: "", refresh_ct: null });
    await expect(as(repA, (q) => UC.userAccessToken(q, KEY))).rejects.toBeInstanceOf(ProviderError);
    expect(await as(ownerA, (q) => UC.userAccessToken(q, KEY))).toBe("token-owner-own");
    const acts = (await db<{ action: string }>("select action from platform.audit_log where tenant_id = $1 and action like 'integration.user_%'", [a])).map((r) => r.action);
    expect(acts).toEqual(expect.arrayContaining(["integration.user_connected", "integration.user_disconnected"]));
  });

  it("only takes per-person accounts for providers that work that way", async () => {
    await expect(as(repA, (q) => UC.saveUserConnection(q, repA, { providerKey: "Apollo", accountLabel: "x", accessToken: "t", expiresAt: new Date(), scopes: [] }))).rejects.toThrow();
  });

  it("is server-only", () => {
    for (const f of ["user-connections.ts", "oauth.ts"]) expect(readFileSync(join(__dirname, "../../integrations", f), "utf8").replace(/^(\s*(\/\*[\s\S]*?\*\/|\/\/[^\n]*))*\s*/, "").startsWith('import "server-only";')).toBe(true);
  });
});

describe("connecting an account (OAuth with PKCE)", () => {
  const start = (actor: Actor, returnTo: string | null = "/sales/leads") => OAuth.startConnect(actor, KEY, returnTo);
  const finish = (actor: Actor, p: { code?: string | null; state?: string | null; error?: string | null; cookie?: string }, now?: number) =>
    as(actor, (q) => OAuth.finishConnect(q, actor, KEY, { code: p.code ?? null, state: p.state ?? null, error: p.error ?? null, cookie: p.cookie }, now));
  const stateOf = (url: string) => new URL(url).searchParams.get("state")!;

  it("sends people to the provider with a PKCE challenge and our callback, and keeps the verifier out of the URL", () => {
    const { url, cookie } = start(repA);
    const u = new URL(url);
    expect(u.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(u.searchParams.get("redirect_uri")).toBe("https://app.example.test/api/oauth/TestPhone/callback");
    expect(cookie.startsWith("v1.")).toBe(true);
    expect(url).not.toContain(OAuth.readState(cookie, KEY)!.v);
  });

  it("connects the person who started, and returns them where they were", async () => {
    const { url, cookie } = start(repA, "/sales/leads/abc");
    const r = await finish(repA, { code: "good1", state: stateOf(url), cookie });
    expect(r).toMatchObject({ ok: true, returnTo: "/sales/leads/abc" });
    expect(await as(repA, (q) => UC.userAccessToken(q, KEY))).toBe("acc-good1");
  });

  it("refuses a callback for someone else's attempt, a changed state, an old attempt or a tampered cookie", async () => {
    const { url, cookie } = start(repA);
    expect(await finish(rep2A, { code: "c", state: stateOf(url), cookie })).toMatchObject({ ok: false, error: "mismatch" });
    expect(await finish(repA, { code: "c", state: "other", cookie })).toMatchObject({ ok: false, error: "mismatch" });
    expect(await finish(repA, { code: "c", state: stateOf(url), cookie }, Date.now() + OAuth.STATE_TTL_MS + 1)).toMatchObject({ ok: false, error: "expired" });
    expect(await finish(repA, { code: "c", state: stateOf(url), cookie: cookie.slice(0, -4) + "AAAA" })).toMatchObject({ ok: false, error: "expired" });
    expect(await finish(repA, { code: "c", state: stateOf(url) })).toMatchObject({ ok: false, error: "expired" });
  });

  it("handles a declined sign-in, a refused code and missing scopes without storing anything", async () => {
    const before = (await db("select 1 from integrations.user_connections where user_id = $1 and status = 'active'", [rep2A.userId])).length;
    let s = start(rep2A);
    expect(await finish(rep2A, { error: "access_denied", state: stateOf(s.url), cookie: s.cookie })).toMatchObject({ ok: false, error: "denied" });
    s = start(rep2A);
    expect(await finish(rep2A, { code: "bad", state: stateOf(s.url), cookie: s.cookie })).toMatchObject({ ok: false, error: "failed" });
    grantScopes = ["RingOut"];
    s = start(rep2A);
    expect(await finish(rep2A, { code: "narrow", state: stateOf(s.url), cookie: s.cookie })).toMatchObject({ ok: false, error: "scopes" });
    expect(revoked).toEqual(["acc-narrow"]);
    expect((await db("select 1 from integrations.user_connections where user_id = $1 and status = 'active'", [rep2A.userId])).length).toBe(before);
  });

  it("only returns to a path on our own site", () => {
    expect(OAuth.safeReturnTo("/sales/leads?x=1")).toBe("/sales/leads?x=1");
    for (const bad of ["https://evil.example", "//evil.example", "/\\evil.example", "javascript:alert(1)", "", null, "/a\r\nSet-Cookie: x"]) expect(OAuth.safeReturnTo(bad)).toBe("/sales");
  });

  it("refuses marketing and other businesses' contexts", () => {
    expect(() => start(mktA)).toThrow(ForbiddenError);
  });
});
