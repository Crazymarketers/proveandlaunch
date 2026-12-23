import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import * as C from "@/platform/admin/commands";
import { partners } from "@/platform/admin/console";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { checkServerSecret, failingProviders, serverSecretStatus, setLiveHttp } from "@/platform/integrations/live";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

/**
 * Platform Stripe and the sales assistant's AI model keep their keys as server secrets (Worker secrets). The console
 * shows them on Integrations with a status, the masked key and a live check, but never the key, and never takes one.
 * The research AI model card lists the models its provider offers. No network: a fake transport plays each provider.
 */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const meta = { ip: "203.0.113.8", userAgent: "vitest" };
const STRIPE_GOOD = "sk_test_" + "s".repeat(24) + "Gd42";
const STRIPE_BAD = "sk_test_" + "x".repeat(24) + "Bd13";
const STRIPE_RESTRICTED = "rk_test_" + "r".repeat(24) + "Rs77";
const ANTHROPIC_GOOD = "sk-ant-api03-" + "a".repeat(30) + "An01";
const LLM_GOOD = "sk-proj-" + "g".repeat(30) + "Lm55";
const LLM_OTHER = "sk-proj-" + "o".repeat(30) + "Ot66";

type Seen = { url: string; headers: Record<string, string> };
let seen: Seen[] = [];
let down = false;
const reply = (status: number, body: unknown) => ({ status, headers: { get: () => null }, text: async () => JSON.stringify(body) });
const http: Http = async (url, init) => {
  seen.push({ url, headers: init.headers });
  if (down) throw new TypeError("fetch failed");
  const bearer = (init.headers.authorization ?? "").replace("Bearer ", "");
  if (url === "https://api.stripe.com/v1/balance") {
    if (bearer === STRIPE_GOOD) return reply(200, { object: "balance", livemode: false, available: [] });
    if (bearer === STRIPE_RESTRICTED) return reply(403, { error: { type: "invalid_request_error", message: "The provided key does not have the required permissions" } });
    return reply(401, { error: { type: "invalid_request_error", message: `Invalid API Key provided: ${bearer}` } });
  }
  if (url === "https://api.anthropic.com/v1/models")
    return init.headers["x-api-key"] === ANTHROPIC_GOOD ? reply(200, { data: [{ id: "claude-sonnet-5-5" }, { id: "claude-haiku-5-5" }] }) : reply(401, { error: { type: "authentication_error" } });
  if (url === "https://llm.example.test/v1/models")
    return bearer === LLM_GOOD ? reply(200, { data: [{ id: "gpt-4o-mini" }, { id: "text-embedding-3-small" }, { id: "<script>" }, { id: "gpt-4o-mini" }] }) : reply(401, {});
  if (url === "https://other.example.test/v1/models") return reply(200, { data: [{ id: "leaked-if-you-see-this" }] });
  return reply(404, {});
};

const ENV_NAMES = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_CONNECT_WEBHOOK_SECRET", "ANTHROPIC_API_KEY", "AI_ADAPTER", "AI_MODEL"] as const;
const saved = Object.fromEntries(ENV_NAMES.map((n) => [n, process.env[n]]));
const setEnv = (v: Partial<Record<(typeof ENV_NAMES)[number], string | undefined>>) => { for (const n of ENV_NAMES) { if (v[n] === undefined) delete process.env[n]; else process.env[n] = v[n]; } };

let admin: Actor, owner: Actor;
beforeAll(async () => {
  setLiveHttp(http);
  const t = await makeTenant();
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
});
afterAll(() => { setLiveHttp(); setEnv(saved); });
beforeEach(async () => {
  seen = []; down = false; setEnv({});
  await db("update integrations.providers set server_checked_at = null, server_check_ok = null, server_check_note = null, server_check_last4 = null where key in ('Stripe','assistant_llm')");
});

const card = async (key: string) => (await withPlatform(PLATFORM_ACTOR, (q) => partners(q))).find((p) => p.key === key)!;

describe("server-secret partners on Console → Integrations", () => {
  it("are listed by the migration: Stripe under Payments, both AI models under AI", async () => {
    const rows = await db<{ key: string; pillar: string; key_type: string; category: string }>(
      `select key, pillar, key_type, category from integrations.providers where key in ('Stripe','assistant_llm','research_llm') order by key collate "C"`);
    expect(rows).toEqual([
      { key: "Stripe", pillar: "Payments", key_type: "Server secret", category: "payments" },
      { key: "assistant_llm", pillar: "AI", key_type: "Server secret", category: "ai" },
      { key: "research_llm", pillar: "AI", key_type: "Platform key", category: "research" },
    ]);
  });

  it("show Not connected and Not set when the Worker secret is missing", async () => {
    const s = await card("Stripe");
    expect(s.status).toBe("Not connected");
    expect(s.mask).toBe("Not set");
    expect(s.serverSecret).toMatchObject({ set: false, envName: "STRIPE_SECRET_KEY", extras: [{ set: false }, { set: false }] });
  });

  it("show the key masked (prefix and last four only), test or live, and which webhook secrets are set", async () => {
    setEnv({ STRIPE_SECRET_KEY: STRIPE_GOOD, STRIPE_WEBHOOK_SECRET: "whsec_" + "w".repeat(30) });
    const s = await card("Stripe");
    expect(s.mask).toBe("sk_test_••••Gd42");
    expect(JSON.stringify(s)).not.toContain(STRIPE_GOOD);
    expect(s.serverSecret).toMatchObject({ set: true, mode: "Test", extras: [{ label: "Billing webhook secret", set: true }, { set: false }] });
    expect(serverSecretStatus("Stripe", { STRIPE_SECRET_KEY: "sk_live_" + "l".repeat(24) + "Lv99" })).toMatchObject({ mode: "Live", prefix: "sk_live_", last4: "Lv99" });
    expect(serverSecretStatus("Stripe", { STRIPE_SECRET_KEY: "weird-" + "q".repeat(24) + "Wq12" })).toMatchObject({ prefix: "", last4: "Wq12" });
  });

  it("check Stripe with the free balance read, green for a working key, never echoing the key", async () => {
    expect(await checkServerSecret("Stripe", { STRIPE_SECRET_KEY: STRIPE_GOOD })).toEqual({ ok: true, note: "Key works · test mode" });
    expect(seen.map((s) => s.url)).toEqual(["https://api.stripe.com/v1/balance"]);
    const bad = await checkServerSecret("Stripe", { STRIPE_SECRET_KEY: STRIPE_BAD });
    expect(bad).toMatchObject({ ok: false, refused: true, reason: expect.stringMatching(/Stripe refused this key.*STRIPE_SECRET_KEY/) });
    expect(JSON.stringify(bad)).not.toContain(STRIPE_BAD);
    expect(await checkServerSecret("Stripe", { STRIPE_SECRET_KEY: STRIPE_RESTRICTED })).toMatchObject({ ok: true, note: expect.stringMatching(/restricted key/) });
    down = true;
    expect(await checkServerSecret("Stripe", { STRIPE_SECRET_KEY: STRIPE_GOOD })).toMatchObject({ ok: false, refused: false });
    expect(await checkServerSecret("Stripe", {})).toBeNull();
  });

  it("check the assistant's Anthropic key with the free model list and say whether the chosen model is offered", async () => {
    expect(await checkServerSecret("assistant_llm", { ANTHROPIC_API_KEY: ANTHROPIC_GOOD, AI_MODEL: "claude-sonnet-5-5" })).toEqual({ ok: true, note: "Key works" });
    process.env.AI_MODEL = "claude-sonnet-5-5";
    expect(await checkServerSecret("assistant_llm", { ANTHROPIC_API_KEY: ANTHROPIC_GOOD })).toEqual({ ok: true, note: "Key works · claude-sonnet-5-5 is available" });
    expect(seen.at(-1)?.headers["anthropic-version"]).toBeTruthy();
    expect(serverSecretStatus("assistant_llm", { ANTHROPIC_API_KEY: ANTHROPIC_GOOD })).toMatchObject({ prefix: "sk-ant-api03-", switchedOn: false });
    expect(serverSecretStatus("assistant_llm", { ANTHROPIC_API_KEY: ANTHROPIC_GOOD, AI_ADAPTER: "live" })).toMatchObject({ switchedOn: true });
  });

  it("record the console check (audited), turning the card green, then red, and the header names a refused key", async () => {
    setEnv({ STRIPE_SECRET_KEY: STRIPE_GOOD });
    const r = await C.checkKey(admin, meta, { key: "Stripe" });
    expect(r).toMatchObject({ ok: true, message: expect.stringMatching(/Stripe key works/) });
    expect((await card("Stripe")).status).toBe("Healthy");
    expect((await card("Stripe")).keyCheck).toMatchObject({ ok: true, note: "Key works · test mode" });
    const [log] = await db<{ action: string; metadata: Record<string, unknown> }>("select action, metadata from platform.audit_log where actor_user_id = $1 order by at desc limit 1", [admin.userId]);
    expect(log.action).toBe("key.checked");
    expect(JSON.stringify(log)).not.toContain(STRIPE_GOOD);

    setEnv({ STRIPE_SECRET_KEY: STRIPE_BAD });
    // A new key in Cloudflare starts unchecked: the old green doesn't carry over.
    expect((await card("Stripe")).keyCheck).toBeNull();
    expect(await C.checkKey(admin, meta, { key: "Stripe" })).toMatchObject({ ok: false });
    expect((await card("Stripe")).status).toBe("Errors");
    expect(await withPlatform(PLATFORM_ACTOR, (q) => failingProviders(q))).toContain("Stripe");
  });

  it("never take a key on the console: pasting, saving or rotating a server secret is refused", async () => {
    setEnv({ STRIPE_SECRET_KEY: STRIPE_GOOD });
    expect(await C.checkKey(admin, meta, { key: "Stripe", secret: STRIPE_BAD })).toMatchObject({ ok: false, error: expect.stringMatching(/server secret/) });
    expect(await C.setProviderKey(admin, meta, { key: "Stripe", secret: STRIPE_BAD, reason: "Trying to paste" })).toMatchObject({ ok: false, error: expect.stringMatching(/server secret/) });
    expect(await C.rotateKey(admin, meta, { key: "assistant_llm", reason: "Rotate it" })).toMatchObject({ ok: false, error: expect.stringMatching(/server secret/) });
    expect(seen).toHaveLength(0);
    const vault = await db("select 1 from integrations.provider_keys k join integrations.providers p on p.id = k.provider_id where p.key in ('Stripe','assistant_llm') and k.created_at > now() - interval '1 minute'");
    expect(vault).toHaveLength(0);
  });

  it("only let the super admin check them", async () => {
    setEnv({ STRIPE_SECRET_KEY: STRIPE_GOOD });
    await expect(C.checkKey(owner, meta, { key: "Stripe" })).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("research AI model options", () => {
  const settings = { baseUrl: "https://llm.example.test/v1", chatModel: "gpt-4o-mini", embeddingModel: "text-embedding-3-small" };
  beforeEach(async () => {
    await db("delete from integrations.research_model_settings");
    await db("update integrations.provider_keys set revoked_at = now() where provider_id = (select id from integrations.providers where key = 'research_llm') and (revoked_at is null or revoked_at > now())");
  });
  // Leave no research model key behind: other files count the research_llm keys from zero.
  afterAll(async () => {
    await db("delete from integrations.research_model_settings");
    await db("delete from integrations.vault_secrets where ref in (select k.vault_ref from integrations.provider_keys k join integrations.providers p on p.id = k.provider_id where p.key = 'research_llm')");
    await db("delete from integrations.provider_keys where provider_id = (select id from integrations.providers where key = 'research_llm')");
    await db("update integrations.providers set status = 'disconnected' where key = 'research_llm'");
  });

  it("lists the provider's models for a pasted key at the typed address, dropping names that aren't model names", async () => {
    const r = await C.researchModelOptions(admin, meta, { baseUrl: settings.baseUrl, secret: LLM_GOOD });
    expect(r).toMatchObject({ ok: true, models: ["gpt-4o-mini", "text-embedding-3-small"] });
    expect(await C.researchModelOptions(admin, meta, { baseUrl: settings.baseUrl, secret: LLM_OTHER })).toMatchObject({ ok: false, error: expect.stringMatching(/refused this key/) });
  });

  it("asks with the saved key only at the saved address, so a typed address can't receive the saved key", async () => {
    expect(await C.researchModelOptions(admin, meta, {})).toMatchObject({ ok: false, error: expect.stringMatching(/Paste the key first/) });
    expect(await C.setResearchModel(admin, meta, { ...settings, secret: LLM_GOOD, reason: "Set the research model" })).toMatchObject({ ok: true });
    seen = [];
    const r = await C.researchModelOptions(admin, meta, { baseUrl: "https://other.example.test/v1" });
    expect(r).toMatchObject({ ok: true, models: ["gpt-4o-mini", "text-embedding-3-small"] });
    expect(seen.map((s) => s.url)).toEqual(["https://llm.example.test/v1/models"]);
  });

  it("refuses an http address and anyone but the super admin", async () => {
    expect(await C.researchModelOptions(admin, meta, { baseUrl: "http://llm.example.test/v1", secret: LLM_GOOD })).toMatchObject({ ok: false });
    await expect(C.researchModelOptions(owner, meta, { baseUrl: settings.baseUrl, secret: LLM_GOOD })).rejects.toBeInstanceOf(ForbiddenError);
  });
});
