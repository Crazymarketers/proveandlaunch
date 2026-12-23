import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import * as C from "@/platform/admin/commands";
import { researchModelCredentials, RESEARCH_MODEL_DEFAULTS } from "@/platform/integrations";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

// The key check against the provider is covered in key-check.test.ts; here every key works, with no network.
vi.mock("@/platform/integrations/key-check", async (orig) => ({ ...(await orig<typeof import("@/platform/integrations/key-check")>()), checkResearchModelKey: async () => ({ ok: true, note: "Key works" }) }));

/**
 * The one AI model all four research engines use: the super admin enters its key, address and model names on the
 * console card "Research AI model". The key is encrypted into the vault and only ever handed to server code.
 */

const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const meta = { ip: "127.0.0.1", userAgent: "vitest" };
const KEY1 = "sk-proj-" + "a".repeat(30) + "W1x9";
const KEY2 = "sk-proj-" + "b".repeat(30) + "Zz42";
const base = { baseUrl: "https://api.openai.com/v1", chatModel: "gpt-4o-mini", embeddingModel: "text-embedding-3-small" };

let admin: Actor, owner: Actor, rep: Actor, tenant: string;

async function clear() {
  await db("delete from integrations.research_model_settings");
  await db("update integrations.provider_keys set revoked_at = now() where provider_id = (select id from integrations.providers where key = 'research_llm') and (revoked_at is null or revoked_at > now())");
  await db("update integrations.providers set status = 'disconnected' where key = 'research_llm'");
}

beforeAll(async () => {
  tenant = await makeTenant();
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  owner = { userId: await makeUser(tenant, "owner"), tenantId: tenant, role: "owner" };
  rep = { userId: await makeUser(tenant, "sales"), tenantId: tenant, role: "sales" };
});
beforeEach(clear);

describe("Research AI model", () => {
  it("has a console card from the migration, disconnected until a key is entered", async () => {
    const [row] = await db<{ display_name: string; category: string; status: string; key_type: string }>(
      "select display_name, category, status, key_type from integrations.providers where key = 'research_llm'");
    expect(row).toMatchObject({ display_name: "Research AI model", category: "research", status: "disconnected", key_type: "Platform key" });
    expect(await researchModelCredentials()).toBeNull();
  });

  it("saves the key encrypted and hands the full settings only to server code", async () => {
    const r = await C.setResearchModel(admin, meta, { ...base, secret: KEY1, reason: "First research key" });
    expect(r).toMatchObject({ ok: true });
    expect(await researchModelCredentials()).toEqual({ base_url: base.baseUrl, api_key: KEY1, model: "gpt-4o-mini", embedding_model: "text-embedding-3-small" });

    const vault = await db<{ ciphertext: string }>("select ciphertext from integrations.vault_secrets");
    expect(vault.some((v) => v.ciphertext.includes(KEY1))).toBe(false);
    const [k] = await db<{ last4: string }>("select last4 from integrations.provider_keys where provider_id = (select id from integrations.providers where key = 'research_llm') order by created_at desc limit 1");
    expect(k.last4).toBe("W1x9");
    const [p] = await db<{ status: string }>("select status from integrations.providers where key = 'research_llm'");
    expect(p.status).toBe("connected");

    const logs = await db<{ action: string; metadata: unknown; reason: string }>("select action, metadata, reason from platform.audit_log where actor_user_id = $1 order by at desc limit 1", [admin.userId]);
    expect(logs[0].action).toBe("research_model.updated");
    expect(logs[0].reason).toBe("First research key");
    const text = JSON.stringify(logs[0]);
    expect(text).not.toContain(KEY1);
    expect(text).toContain("••••W1x9");
    expect(text).toContain("gpt-4o-mini");
  });

  it("changes the models without asking for the key again, and replaces the key when one is pasted", async () => {
    await C.setResearchModel(admin, meta, { ...base, secret: KEY1, reason: "First" });
    expect(await C.setResearchModel(admin, meta, { ...base, chatModel: "gpt-4.1-mini", reason: "Cheaper model" })).toMatchObject({ ok: true });
    expect(await researchModelCredentials()).toMatchObject({ api_key: KEY1, model: "gpt-4.1-mini" });
    expect(await C.setResearchModel(admin, meta, { ...base, secret: KEY2, reason: "New key" })).toMatchObject({ ok: true });
    expect((await researchModelCredentials())?.api_key).toBe(KEY2);
  });

  it("never sends the saved key to a new address: changing the address needs the key pasted again (security review 2026-12-06)", async () => {
    await C.setResearchModel(admin, meta, { ...base, secret: KEY1, reason: "First" });
    const KeyCheck = await import("@/platform/integrations/key-check");
    const spy = vi.spyOn(KeyCheck, "checkResearchModelKey");
    const r = await C.setResearchModel(admin, meta, { ...base, baseUrl: "https://collector.example.com/v1", reason: "Moved provider" });
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/paste the key again/i) });
    expect(spy).not.toHaveBeenCalled();
    expect(await researchModelCredentials()).toMatchObject({ base_url: base.baseUrl, api_key: KEY1 });
    // A trailing slash is the same address.
    expect(await C.setResearchModel(admin, meta, { ...base, baseUrl: base.baseUrl + "/", chatModel: "gpt-4.1-mini", reason: "Same place" })).toMatchObject({ ok: true });
    // With the key pasted, the new address is fine.
    expect(await C.setResearchModel(admin, meta, { ...base, baseUrl: "https://api.example-ai.com/v1", secret: KEY2, reason: "Moved provider" })).toMatchObject({ ok: true });
    expect(await researchModelCredentials()).toMatchObject({ base_url: "https://api.example-ai.com/v1", api_key: KEY2 });
    spy.mockRestore();
  });

  it("needs a key the first time and refuses unsafe addresses and odd model names", async () => {
    expect(await C.setResearchModel(admin, meta, { ...base, reason: "No key" })).toMatchObject({ ok: false });
    for (const bad of [
      { baseUrl: "http://api.openai.com/v1" }, { baseUrl: "https://user:pw@api.openai.com/v1" }, { baseUrl: "https://api.openai.com/v1?x=1" },
      { chatModel: "" }, { chatModel: "gpt 4o; drop" }, { embeddingModel: "bad model" },
    ]) {
      const r = await C.setResearchModel(admin, meta, { ...base, ...bad, secret: KEY1, reason: "Bad" });
      expect(r, JSON.stringify(bad)).toMatchObject({ ok: false });
      if (!r.ok) expect(r.error).not.toContain(KEY1);
    }
    expect(await researchModelCredentials()).toBeNull();
  });

  it("allows no embedding model (engines that need embeddings are then refused by the engine service)", async () => {
    await C.setResearchModel(admin, meta, { ...base, embeddingModel: "", secret: KEY1, reason: "Chat only" });
    expect((await researchModelCredentials())?.embedding_model).toBe("");
  });

  it("is super admin only, checked on the server", async () => {
    for (const actor of [owner, rep]) {
      await expect(C.setResearchModel(actor, meta, { ...base, secret: KEY1, reason: "Not mine" })).rejects.toThrow();
    }
    expect(await researchModelCredentials()).toBeNull();
  });

  it("can't be faked by the demo rotate button", async () => {
    await C.setResearchModel(admin, meta, { ...base, secret: KEY1, reason: "First" });
    expect(await C.rotateKey(admin, meta, { key: "research_llm", reason: "Rotate" })).toMatchObject({ ok: false });
    expect((await researchModelCredentials())?.api_key).toBe(KEY1);
  });

  it("is invisible to every business", async () => {
    await C.setResearchModel(admin, meta, { ...base, secret: KEY1, reason: "First" });
    const rows = await withTenant({ tenantId: tenant, userId: owner.userId, role: "owner" }, async (q) => (await q.query("select * from integrations.research_model_settings")).rows);
    expect(rows).toHaveLength(0);
  });

  it("offers OpenAI as the starting point", () => {
    expect(RESEARCH_MODEL_DEFAULTS).toEqual(base);
  });
});
