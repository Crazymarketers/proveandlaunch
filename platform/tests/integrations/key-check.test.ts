import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import * as C from "@/platform/admin/commands";
import { partners } from "@/platform/admin/console";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { checkProviderKey } from "@/platform/integrations/key-check";
import { failingProviders, providerHealth, setLiveHttp, syncProvider } from "@/platform/integrations/live";
import { headerHealth, partnerStatus, type StatusInput } from "@/platform/integrations/status";
import { CHECK_CODE } from "@/platform/integrations/adapters/oauth-check";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

/**
 * The console checks every provider key with the provider when it's pasted (red or green), saves only keys that work,
 * and every screen and the header use one status rule. No network: a fake transport plays each provider.
 */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const meta = { ip: "203.0.113.7", userAgent: "vitest" };
const GOOD = "good_" + "k".repeat(20) + "A1b2";
const BAD = "bad__" + "x".repeat(20) + "Z9y8";
const NOT_MASTER = "plain" + "m".repeat(20) + "M4st";
// A long signed token like the ones TheirStack issues (header.payload.signature), well past the old 200-character limit.
const LONG = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9." + "eyJzdWIiOiJ0ZXN0In0".repeat(150) + "." + "s1G-n_tUrE".repeat(20) + "Zq9w";

type Seen = { url: string; method: string; headers: Record<string, string>; body?: string };
let seen: Seen[] = [];
let down = false;
const reply = (status: number, body: unknown) => ({ status, headers: { get: () => null }, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
const keyOf = (h: Record<string, string>) => h["x-api-key"] ?? h.api_key ?? h.Authorization?.replace("Bearer ", "") ?? h.authorization?.replace("Bearer ", "") ?? "";
const http: Http = async (url, init) => {
  seen.push({ url, method: init.method, headers: init.headers, body: init.body });
  if (down) throw new TypeError("fetch failed");
  const key = keyOf(init.headers);
  if (url === "https://api.theirstack.com/v1/billing/credit-balance")
    return key === LONG ? reply(200, { credits_left: 980 }) : reply(401, { detail: "Invalid token" });
  if (url.startsWith("https://api.apollo.io/api/v1/usage_stats/credit_usage_stats"))
    return key === GOOD || key === LONG ? reply(200, { credit_usage_stats: { lead_credit: { left_over: 2150, limit: 5000 } } }) : reply(key === NOT_MASTER ? 403 : 401, { error: "Invalid access credentials." });
  if (url.startsWith("https://api.apollo.io/api/v1/usage_stats/api_usage_stats")) return reply(200, {});
  if (url === "https://api.telnyx.com/v2/balance")
    return key === GOOD ? reply(200, { data: { balance: "312.40", currency: "USD", record_type: "balance" } }) : reply(401, { errors: [{ code: "10009", title: "Authentication failed" }] });
  if (url === "https://api.resend.com/domains") {
    if (key === GOOD) return reply(200, { data: [{ id: "d1" }, { id: "d2" }] });
    if (key === NOT_MASTER) return reply(401, { statusCode: 401, name: "restricted_api_key", message: "This API key is restricted to only send emails" });
    return reply(400, { statusCode: 400, name: "validation_error", message: "API key is invalid" });
  }
  if (url.startsWith("https://open-api.saleshandy.com/v1/sequences"))
    return key === GOOD ? reply(200, { payload: [{ id: "s1", title: "Intro", active: true, steps: [{ id: "st1" }] }] }) : reply(401, { message: "Unauthorized" });
  if (url === "https://llm.example.test/v1/models")
    return key === GOOD ? reply(200, { data: [{ id: "gpt-4o-mini" }, { id: "text-embedding-3-small" }] }) : reply(401, { error: { message: "Incorrect API key" } });
  if (url === "https://oauth2.googleapis.com/token") {
    const f = new URLSearchParams(init.body ?? "");
    return f.get("client_secret") === GOOD ? reply(400, { error: "invalid_grant", error_description: "Malformed auth code." }) : reply(401, { error: "invalid_client", error_description: "Unauthorized" });
  }
  return reply(404, {});
};

let admin: Actor, owner: Actor;
const env = { g: process.env.GOOGLE_CALENDAR_CLIENT_ID, app: process.env.APP_URL };
beforeAll(async () => {
  setLiveHttp(http);
  process.env.APP_URL = "https://app.example.test";
  const t = await makeTenant();
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  await db("insert into integrations.providers(key, display_name, category) values ('Apollo','Apollo','contacts') on conflict do nothing");
});
afterAll(() => { setLiveHttp(); process.env.GOOGLE_CALENDAR_CLIENT_ID = env.g; process.env.APP_URL = env.app; });
beforeEach(() => { seen = []; down = false; });

const keysFor = (key: string) => db<{ last4: string; check_ok: boolean | null; check_note: string | null }>(
  "select k.last4, k.check_ok, k.check_note from integrations.provider_keys k join integrations.providers p on p.id = k.provider_id where p.key = $1 order by k.created_at desc", [key]);

describe("checking a key with the provider", () => {
  it("turns green for a working Apollo key, using only the free balance read", async () => {
    expect(await checkProviderKey("Apollo", GOOD)).toEqual({ ok: true, note: "2,150 credits" });
    expect(seen.every((s) => s.url.includes("/usage_stats/"))).toBe(true);
  });
  it("turns red with a plain reason for a refused key, and says when it isn't a master key", async () => {
    expect(await checkProviderKey("Apollo", BAD)).toMatchObject({ ok: false, refused: true, reason: expect.stringMatching(/Apollo refused this key/) });
    expect(await checkProviderKey("Apollo", NOT_MASTER)).toMatchObject({ ok: false, refused: true, reason: expect.stringMatching(/isn’t a master key/) });
  });
  it("says it couldn't check, not refused, when the provider can't be reached", async () => {
    down = true;
    expect(await checkProviderKey("Apollo", GOOD)).toMatchObject({ ok: false, refused: false, reason: expect.stringMatching(/couldn’t reach Apollo/) });
  });
  it("checks the voice account's key by reading its balance", async () => {
    expect(await checkProviderKey("Telnyx", GOOD)).toEqual({ ok: true, note: "Key works · balance $312.40" });
    expect(await checkProviderKey("Telnyx", BAD)).toMatchObject({ ok: false, refused: true });
  });
  it("accepts a sending-only email key and refuses an unknown one, sending nothing", async () => {
    expect(await checkProviderKey("Resend", GOOD)).toEqual({ ok: true, note: "Key works · 2 sending domains" });
    expect(await checkProviderKey("Resend", NOT_MASTER)).toEqual({ ok: true, note: "Key works · sending only" });
    expect(await checkProviderKey("Resend", BAD)).toMatchObject({ ok: false, refused: true });
    expect(seen.every((s) => s.method === "GET" && !s.url.includes("/emails"))).toBe(true);
  });
  it("checks a sequencer key by listing its sequences", async () => {
    expect(await checkProviderKey("saleshandy", GOOD)).toEqual({ ok: true, note: "Key works · 1 sequence" });
    expect(await checkProviderKey("saleshandy", BAD)).toMatchObject({ ok: false, refused: true });
  });
  it("checks an OAuth app secret with a made-up code, so nobody signs in and nothing is issued", async () => {
    process.env.GOOGLE_CALENDAR_CLIENT_ID = "";
    expect(await checkProviderKey("GoogleCalendar", GOOD)).toMatchObject({ ok: false, refused: false, reason: expect.stringMatching(/Add GOOGLE_CALENDAR_CLIENT_ID .*in Cloudflare/) });
    process.env.GOOGLE_CALENDAR_CLIENT_ID = "client-123.apps.googleusercontent.com";
    expect(await checkProviderKey("GoogleCalendar", GOOD)).toEqual({ ok: true, note: "App id and secret accepted" });
    expect(await checkProviderKey("GoogleCalendar", BAD)).toMatchObject({ ok: false, refused: true });
    const sent = new URLSearchParams(seen.at(-1)!.body);
    expect(sent.get("code")).toBe(CHECK_CODE);
    expect(sent.get("redirect_uri")).toBe("https://app.example.test/api/oauth/GoogleCalendar/callback");
  });
  it("never puts the key in the reason", async () => {
    const r = await checkProviderKey("Telnyx", BAD);
    expect(JSON.stringify(r)).not.toContain(BAD);
  });
});

describe("connecting a key on the console", () => {
  it("doesn't save a refused key, and says why", async () => {
    const before = (await keysFor("Apollo")).length;
    const r = await C.setProviderKey(admin, meta, { key: "Apollo", secret: BAD, reason: "Trying a key" });
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/refused this key.*Nothing was saved/), check: { ok: false, refused: true } });
    expect((await keysFor("Apollo")).length).toBe(before);
  });
  it("saves a working key with its green check, and audits it without the key", async () => {
    const r = await C.setProviderKey(admin, meta, { key: "Apollo", secret: GOOD, reason: "Go-live key" });
    expect(r).toMatchObject({ ok: true, check: { ok: true, note: "2,150 credits" } });
    expect((await keysFor("Apollo"))[0]).toEqual({ last4: "A1b2", check_ok: true, check_note: "2,150 credits" });
    const a = await db<{ metadata: unknown }>("select metadata from platform.audit_log where action in ('key.connected','key.replaced') order by id desc limit 1");
    expect(JSON.stringify(a[0].metadata)).not.toContain(GOOD);
    const p = (await withPlatform(PLATFORM_ACTOR, (q) => partners(q))).find((x) => x.key === "Apollo")!;
    expect(p.keyCheck).toMatchObject({ ok: true, note: "2,150 credits" });
  });
  it("checks a pasted key without saving it", async () => {
    const before = (await keysFor("Apollo")).length;
    expect(await C.checkKey(admin, meta, { key: "Apollo", secret: BAD })).toMatchObject({ ok: false, check: { ok: false, refused: true } });
    expect(await C.checkKey(admin, meta, { key: "Apollo", secret: GOOD })).toMatchObject({ ok: true, check: { ok: true } });
    expect((await keysFor("Apollo")).length).toBe(before);
  });
  it("re-checks the saved key, records red when the provider now refuses it, and audits the check", async () => {
    // The key in the vault stays GOOD; make the provider refuse it now.
    setLiveHttp(async (url, init) => url.includes("credit_usage_stats") ? reply(401, {}) : http(url, init));
    const r = await C.checkKey(admin, meta, { key: "Apollo" });
    setLiveHttp(http);
    expect(r).toMatchObject({ ok: false, check: { ok: false, refused: true } });
    expect((await keysFor("Apollo"))[0]).toMatchObject({ check_ok: false });
    expect((await db("select 1 from platform.audit_log where action = 'key.checked'")).length).toBeGreaterThan(0);
    const p = (await withPlatform(PLATFORM_ACTOR, (q) => partners(q))).find((x) => x.key === "Apollo")!;
    expect(p.status).toBe("Errors");
    expect(await withPlatform(PLATFORM_ACTOR, (q) => failingProviders(q))).toContain("Apollo");
    // Green again once it works.
    expect(await C.checkKey(admin, meta, { key: "Apollo" })).toMatchObject({ ok: true });
    expect(await withPlatform(PLATFORM_ACTOR, (q) => failingProviders(q))).not.toContain("Apollo");
  });
  it("keeps the last real answer when the provider can't be reached", async () => {
    down = true;
    await C.checkKey(admin, meta, { key: "Apollo" });
    down = false;
    expect((await keysFor("Apollo"))[0]).toMatchObject({ check_ok: true });
  });
  it("marks the saved key red when a sync is refused, and green again when one works", async () => {
    const flag = process.env.APOLLO_ADAPTER;
    process.env.APOLLO_ADAPTER = "live";
    await db("update integrations.provider_state set breaker = 'closed', failures = 0, window_count = 0 where provider_id = (select id from integrations.providers where key = 'Apollo')");
    setLiveHttp(async (url, init) => url.includes("credit_usage_stats") ? reply(401, {}) : http(url, init));
    expect(await syncProvider("Apollo")).toMatchObject({ ok: false });
    expect((await keysFor("Apollo"))[0]).toMatchObject({ check_ok: false, check_note: expect.stringMatching(/refused/) });
    setLiveHttp(http);
    await db("update integrations.provider_state set breaker = 'closed', failures = 0, window_count = 0 where provider_id = (select id from integrations.providers where key = 'Apollo')");
    expect(await syncProvider("Apollo")).toMatchObject({ ok: true });
    expect((await keysFor("Apollo"))[0]).toMatchObject({ check_ok: true, check_note: "2,150 credits" });
    process.env.APOLLO_ADAPTER = flag;
  });
  it("saves a key that couldn't be checked (provider down, daily allowance spent) with no check recorded, and says so", async () => {
    down = true;
    const r = await C.setProviderKey(admin, meta, { key: "Apollo", secret: "down" + GOOD, reason: "Allowance spent today" });
    down = false;
    expect(r).toMatchObject({ ok: true, message: expect.stringMatching(/saved, but it couldn’t be checked yet.*Check saved key later/), check: { ok: false, refused: false } });
    expect((r as { message: string }).message).not.toMatch(/still connect/);
    expect((await keysFor("Apollo"))[0]).toEqual({ last4: "A1b2", check_ok: null, check_note: null });
    const p = (await withPlatform(PLATFORM_ACTOR, (q) => partners(q))).find((x) => x.key === "Apollo")!;
    expect(p.keyCheck).toBeNull();
    expect(p.status).not.toBe("Errors");
    // Back to a checked key for the tests that follow.
    expect(await C.setProviderKey(admin, meta, { key: "Apollo", secret: GOOD, reason: "Checked key" })).toMatchObject({ ok: true });
  });
  it("saves an app client secret before its client ID is set, and the page says where the client ID goes", async () => {
    process.env.GOOGLE_CALENDAR_CLIENT_ID = "";
    await db("insert into integrations.providers(key, display_name, category) values ('GoogleCalendar','Google Calendar','calendar') on conflict do nothing");
    const r = await C.setProviderKey(admin, meta, { key: "GoogleCalendar", secret: GOOD, reason: "Secret first" });
    expect(r).toMatchObject({ ok: true, message: expect.stringMatching(/couldn’t be checked yet: Add GOOGLE_CALENDAR_CLIENT_ID/) });
    const p = (await withPlatform(PLATFORM_ACTOR, (q) => partners(q))).find((x) => x.key === "GoogleCalendar")!;
    expect(p.appClient).toEqual({ env: "GOOGLE_CALENDAR_CLIENT_ID", set: false, callbacks: [
      "https://app.example.test/api/oauth/GoogleCalendar/callback", "https://app.example.test/api/oauth/Gmail/callback",
      "https://app.example.test/api/company-mail/GoogleWorkspaceMail/callback"] });
    process.env.GOOGLE_CALENDAR_CLIENT_ID = "client-123.apps.googleusercontent.com";
    expect((await withPlatform(PLATFORM_ACTOR, (q) => partners(q))).find((x) => x.key === "GoogleCalendar")!.appClient?.set).toBe(true);
    expect((await withPlatform(PLATFORM_ACTOR, (q) => partners(q))).find((x) => x.key === "Apollo")!.appClient).toBeNull();
  });
  it("still never saves a refused app secret", async () => {
    process.env.GOOGLE_CALENDAR_CLIENT_ID = "client-123.apps.googleusercontent.com";
    expect(await C.setProviderKey(admin, meta, { key: "GoogleCalendar", secret: BAD, reason: "Wrong secret" }))
      .toMatchObject({ ok: false, error: expect.stringMatching(/Google refused the app.*GOOGLE_CALENDAR_CLIENT_ID in Cloudflare.*Nothing was saved/) });
  });
  it("lets only the super admin check or connect keys", async () => {
    await expect(C.checkKey(owner, meta, { key: "Apollo", secret: GOOD })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(C.setProviderKey(owner, meta, { key: "Apollo", secret: GOOD, reason: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(seen.length).toBe(0);
  });
  it("refuses a key for a provider that runs on built-in data", async () => {
    await db("insert into integrations.providers(key, display_name, category) values ('BuiltInOnly','BuiltInOnly','contacts') on conflict do nothing");
    expect(await C.checkKey(admin, meta, { key: "BuiltInOnly", secret: GOOD })).toMatchObject({ ok: false, error: expect.stringMatching(/built-in data/) });
  });
});

describe("the research AI model key", () => {
  const base = { baseUrl: "https://llm.example.test/v1", chatModel: "gpt-4o-mini", embeddingModel: "text-embedding-3-small" };
  it("doesn't save a refused key, and saves a working one with its green check", async () => {
    const r = await C.setResearchModel(admin, meta, { ...base, secret: BAD, reason: "Trying a key" });
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/refused this key.*Nothing was saved/), check: { refused: true } });
    expect((await keysFor("research_llm")).length).toBe(0);
    const ok = await C.setResearchModel(admin, meta, { ...base, secret: GOOD, reason: "Research key" });
    expect(ok).toMatchObject({ ok: true, check: { ok: true, note: "Key works · gpt-4o-mini is available" } });
    expect((await keysFor("research_llm"))[0]).toMatchObject({ check_ok: true });
    expect(seen.every((s) => s.method === "GET" && s.url.endsWith("/models"))).toBe(true);
  });
  it("re-checks the saved key at the saved address, and says when the model isn't offered", async () => {
    expect(await C.checkKey(admin, meta, { key: "research_llm" })).toMatchObject({ ok: true });
    expect(await C.setResearchModel(admin, meta, { ...base, chatModel: "made-up-model", reason: "Other model" })).toMatchObject({ ok: true, check: { note: expect.stringMatching(/isn’t in this provider’s model list/) } });
  });
});

describe("one honest status for every screen and the header", () => {
  const base: StatusInput = { paused: false, connection: "connected", needsKey: true, hasKey: true, checkOk: true, live: true, calls24h: 100, errors24h: 0, latencyMs: 300 };
  it("calls a provider with no key 'Not connected', not 'Errors'", () => {
    expect(partnerStatus({ ...base, connection: "disconnected", hasKey: false, checkOk: null, live: false, calls24h: 0 })).toBe("Not connected");
    expect(partnerStatus({ ...base, needsKey: false, hasKey: false, checkOk: null, connection: "disconnected" })).toBe("Not connected");
  });
  it("calls a refused key or real failures 'Errors'", () => {
    expect(partnerStatus({ ...base, checkOk: false })).toBe("Errors");
    expect(partnerStatus({ ...base, errors24h: 3 })).toBe("Errors");
    expect(partnerStatus({ ...base, errors24h: 1, calls24h: 1000 })).toBe("Healthy");
    expect(partnerStatus({ ...base, live: false, errors24h: 0, calls24h: 0, hasKey: true, connection: "disconnected" })).toBe("Healthy");
  });
  it("puts pause first and spots slow providers", () => {
    expect(partnerStatus({ ...base, paused: true, checkOk: false })).toBe("Paused");
    expect(partnerStatus({ ...base, latencyMs: 2500 })).toBe("Slow");
  });
  it("never says all systems normal while a partner is failing", () => {
    expect(headerHealth(null, [])).toEqual({ ok: true, label: "All systems normal" });
    expect(headerHealth("resolved", ["Apollo"])).toEqual({ ok: false, label: "Apollo needs attention" });
    expect(headerHealth(null, ["Apollo", "Lusha"])).toEqual({ ok: false, label: "2 partners need attention" });
    expect(headerHealth("investigating", ["Apollo"])).toEqual({ ok: false, label: "1 incident: investigating" });
  });
  it("shows real call counts, never sample figures, for a provider that isn't switched on", async () => {
    await db("insert into integrations.providers(key, display_name, category) values ('QuietCo','QuietCo','signals') on conflict do nothing");
    expect(await withPlatform(PLATFORM_ACTOR, (q) => providerHealth(q, "QuietCo"))).toMatchObject({ live: false, calls: "0", errors24h: 0, recentErrors: [], lastSync: "Never", balance: { label: "Not needed", amount: null } });
    // TheirStack switched off: whatever it shows comes from the call log (the old sample figure was 41,200).
    await db("insert into integrations.providers(key, display_name, category) values ('TheirStack','TheirStack','signals') on conflict do nothing");
    const flag = process.env.THEIRSTACK_ADAPTER;
    process.env.THEIRSTACK_ADAPTER = "off";
    const h = await withPlatform(PLATFORM_ACTOR, (q) => providerHealth(q, "TheirStack"));
    process.env.THEIRSTACK_ADAPTER = flag;
    const [{ n }] = await db<{ n: number }>("select count(*)::int n from integrations.provider_calls c join integrations.providers p on p.id = c.provider_id where p.key = 'TheirStack' and c.at > now() - interval '24 hours'");
    expect(h).toMatchObject({ live: false, calls: n.toLocaleString("en-US"), balance: { label: "Not switched on", amount: null } });
  });
});

describe("long partner keys (TheirStack keys were refused as too long)", () => {
  it("checks a TheirStack-style token of thousands of characters with the provider", async () => {
    expect(LONG.length).toBeGreaterThan(2_000);
    const r = await C.checkKey(admin, meta, { key: "TheirStack", secret: LONG });
    // TheirStack may be switched off in this environment; either way the length is never the reason it's refused.
    expect(JSON.stringify(r)).not.toMatch(/too long|longer than/i);
  });
  it("saves a long key pasted with line breaks and spaces, exactly as issued, and keeps only its last four", async () => {
    const pasted = `  ${LONG.slice(0, 900)}\n${LONG.slice(900, 1800)}\r\n\t${LONG.slice(1800)} \u200B\n`;
    const r = await C.setProviderKey(admin, meta, { key: "Apollo", secret: pasted, reason: "Long key" });
    expect(r).toMatchObject({ ok: true, check: { ok: true } });
    // The provider saw the cleaned key, not the pasted text.
    expect(seen.map((x) => x.headers["x-api-key"]).filter(Boolean).every((k) => k === LONG)).toBe(true);
    expect((await keysFor("Apollo"))[0]).toMatchObject({ last4: "Zq9w", check_ok: true });
    const [{ ciphertext }] = await db<{ ciphertext: string }>("select v.ciphertext from integrations.vault_secrets v join integrations.provider_keys k on k.vault_ref = v.ref join integrations.providers p on p.id = k.provider_id where p.key = 'Apollo' order by k.created_at desc limit 1");
    const { decryptVault } = await import("@/shared/security/crypto");
    expect(decryptVault(ciphertext)).toBe(LONG);
    const a = await db<{ metadata: unknown }>("select metadata from platform.audit_log where action in ('key.connected','key.replaced') order by id desc limit 1");
    expect(JSON.stringify(a[0].metadata)).not.toContain(LONG.slice(0, 40));
  });
  it("accepts a key of exactly 16,384 characters and refuses one longer, without calling the provider", async () => {
    const max = "k".repeat(16_380) + "A1b2";
    expect(JSON.stringify(await C.checkKey(admin, meta, { key: "Apollo", secret: max }))).not.toMatch(/longer than/);
    seen = [];
    const over = "k".repeat(16_385);
    const r = await C.setProviderKey(admin, meta, { key: "Apollo", secret: over, reason: "Too long" });
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/longer than any key we accept/) });
    expect(seen).toHaveLength(0);
  });
  it("refuses control characters that could break the header the key is sent in", async () => {
    const r = await C.setProviderKey(admin, meta, { key: "Apollo", secret: GOOD.slice(0, 10) + "\u0000" + GOOD.slice(10), reason: "x" });
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/characters a key can’t contain/) });
  });
  it("still needs the console permission for a long key", async () => {
    await expect(C.setProviderKey(owner, meta, { key: "Apollo", secret: LONG, reason: "x" })).rejects.toBeInstanceOf(ForbiddenError);
  });
});
