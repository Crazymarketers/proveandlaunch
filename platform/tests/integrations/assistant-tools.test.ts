import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import * as C from "@/platform/admin/commands";
import { partners } from "@/platform/admin/console";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { ASSISTANT_TOOLS, RED_LIST, assistantInfo, assistantTool, isAssistantPartner, serviceAddress } from "@/platform/integrations/assistant-tools";
import { checkProviderKey } from "@/platform/integrations/key-check";
import { needsKey, setLiveHttp, takesConsoleKey } from "@/platform/integrations/live";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

/**
 * The personal assistant's tools on Console → Integrations (blueprint v1.1, approved 2026-12-07): every tool is listed
 * with its licence and pinned version, the blueprint's red list never gets in, and every key or token pasted on the
 * console is checked for free with the vendor or the service's health address before it is saved. Super admin only,
 * audited, never shown back. No network: a fake transport plays each vendor and service.
 */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const meta = { ip: "203.0.113.9", userAgent: "vitest" };
const GOOD = "good_" + "a".repeat(24) + "Ok42";
const BAD = "bad__" + "b".repeat(24) + "No13";
const LF_GOOD = "pk-lf-" + "p".repeat(20) + ":sk-lf-" + "s".repeat(20) + "Lf99";

type Seen = { url: string; method: string; headers: Record<string, string> };
let seen: Seen[] = [];
let mode: "normal" | "down" | "busy" | "moved" | "odd" = "normal";
const reply = (status: number, body: unknown) => ({ status, headers: { get: () => null }, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
const secretIn = (h: Record<string, string>) => h["x-api-key"] ?? (h.authorization ?? "").replace(/^(Bearer|Basic) /, "");
const http: Http = async (url, init) => {
  seen.push({ url, method: init.method, headers: init.headers });
  if (mode === "down") throw new TypeError("fetch failed");
  if (mode === "busy") return reply(503, "Service Unavailable");
  if (mode === "moved") return reply(302, "");
  if (mode === "odd") return reply(404, { message: "Not Found" });
  const s = secretIn(init.headers);
  const good = s === GOOD || s === Buffer.from(LF_GOOD).toString("base64");
  if (url === "https://slack.com/api/auth.test") return reply(200, good ? { ok: true, team: "Ours" } : { ok: false, error: "invalid_auth" });
  if (url === "https://api.tavily.com/usage") return good ? reply(200, { key: { usage: 12, limit: 1000 } }) : reply(401, { detail: { error: "Unauthorized: missing or invalid API key." } });
  if (url === "https://api.retellai.com/list-agents") return good ? reply(200, [{ agent_id: "a1" }, { agent_id: "a2" }]) : reply(401, { error_message: "Unauthorized" });
  if (url === "https://mem0.example.test/health" || url === "https://presidio.example.test/health") return good ? reply(200, "ok") : reply(401, "no");
  return good ? reply(200, {}) : reply(401, { error: "invalid key" });
};

let admin: Actor, owner: Actor;
const saved = { ...process.env };
beforeAll(async () => {
  setLiveHttp(http);
  const t = await makeTenant();
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
});
afterAll(() => { setLiveHttp(); process.env = saved; });
beforeEach(() => { seen = []; mode = "normal"; delete process.env.ASSISTANT_MEM0_URL; delete process.env.ASSISTANT_PRESIDIO_URL; });

describe("the assistant tool list", () => {
  it("lists every tool once, each with a licence, a pinned version, a check date and a next step", () => {
    const keys = ASSISTANT_TOOLS.map((t) => t.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const t of ASSISTANT_TOOLS) {
      expect(t.license.spdx, t.key).toMatch(/\S/);
      expect(t.upstream.pinned, t.key).toMatch(/\S/);
      expect(t.upstream.checked, t.key).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(t.next, t.key).toMatch(/\S/);
      if (t.kind === "self_hosted") expect(t.service?.urlEnv, t.key).toBe(`ASSISTANT_${t.key.replace("assistant_", "").toUpperCase()}_URL`);
    }
  });

  it("covers everything the person approved, the later voice and tuning items included", () => {
    const names = ASSISTANT_TOOLS.map((t) => t.name).join(" | ");
    for (const n of ["Exa", "Tavily", "Composio", "Nylas", "Retell", "Langfuse", "Slack", "Asana", "ClickUp", "Teams", "LangGraph", "AgentScope", "Mem0", "Docling", "Presidio",
      "RAGFlow", "browser-use", "Stagehand", "Open Deep Research", "Activepieces", "Chatwoot", "Pipecat", "LiveKit", "Kokoro", "CosyVoice", "DSPy", "GEPA"])
      expect(names).toContain(n);
  });

  it("never lets in the blueprint's red list or a copyleft or source-available licence", () => {
    const text = JSON.stringify(ASSISTANT_TOOLS).toLowerCase();
    for (const r of RED_LIST) expect(ASSISTANT_TOOLS.some((t) => t.name.toLowerCase() === r.toLowerCase()), r).toBe(false);
    for (const t of ASSISTANT_TOOLS) expect(t.license.spdx, t.key).not.toMatch(/AGPL|GPL|SSPL|Elastic|BUSL|Sustainable/i);
    expect(text).not.toContain("cal.diy");
  });

  it("has a partner row for every vendor and self-hosted tool, on the Assistant pillar, and none for libraries", async () => {
    const rows = await db<{ key: string; pillar: string; key_type: string; business_label: string; status: string }>(
      "select key, pillar, key_type, business_label, status from integrations.providers where pillar = 'Assistant' order by key");
    const want = ASSISTANT_TOOLS.filter((t) => t.kind !== "library").map((t) => t.key).sort();
    expect(rows.map((r) => r.key)).toEqual(want);
    for (const r of rows) {
      expect(r.key_type).toBe(assistantTool(r.key)!.kind === "vendor" ? "Platform key" : "Self-hosted");
      // What a business would see never names the provider.
      expect(r.business_label.toLowerCase()).not.toContain(assistantTool(r.key)!.name.toLowerCase().split(" ")[0]);
    }
  });

  it("takes a key on the console for vendor and self-hosted tools, never for libraries, and shows them Not connected until then", async () => {
    expect(takesConsoleKey("assistant_exa") && needsKey("assistant_exa") && isAssistantPartner("assistant_mem0")).toBe(true);
    expect(isAssistantPartner("dspy") || takesConsoleKey("dspy")).toBe(false);
    const p = (await withPlatform(PLATFORM_ACTOR, (q) => partners(q))).find((x) => x.key === "assistant_tavily")!;
    expect(p.status).toBe("Not connected");
    expect(p.liveAdapter).toBe(true);
  });
});

describe("checking a vendor key, for free", () => {
  it("turns green with a plain note, using only the vendor's free account read", async () => {
    expect(await checkProviderKey("assistant_tavily", GOOD)).toEqual({ ok: true, note: "Key works · 12 of 1000 credits used" });
    expect(await checkProviderKey("assistant_retell", GOOD)).toEqual({ ok: true, note: "Key works · 2 agents" });
    expect(seen.map((s) => [s.method, s.url])).toEqual([["GET", "https://api.tavily.com/usage"], ["GET", "https://api.retellai.com/list-agents"]]);
  });

  it("turns red, naming the vendor, when the vendor refuses the key", async () => {
    for (const k of ["assistant_exa", "assistant_composio", "assistant_nylas", "assistant_asana", "assistant_clickup", "assistant_slack"]) {
      const r = await checkProviderKey(k, BAD);
      expect(r, k).toMatchObject({ ok: false, refused: true, reason: expect.stringContaining(`${assistantTool(k)!.name.split(" ")[0]} refused this key`) });
    }
  });

  it("reads Slack's answer from the body, since Slack answers 200 to a bad token", async () => {
    expect(await checkProviderKey("assistant_slack", GOOD)).toEqual({ ok: true, note: "Token works" });
    expect(seen[0]).toMatchObject({ method: "POST", url: "https://slack.com/api/auth.test" });
  });

  it("sends each vendor its own header, and ClickUp the bare token", async () => {
    await checkProviderKey("assistant_exa", GOOD);
    await checkProviderKey("assistant_clickup", GOOD);
    await checkProviderKey("assistant_asana", GOOD);
    expect(seen[0].headers["x-api-key"]).toBe(GOOD);
    expect(seen[1].headers.authorization).toBe(GOOD);
    expect(seen[2].headers.authorization).toBe(`Bearer ${GOOD}`);
  });

  it("asks for Langfuse's two keys as public:secret and sends them as Basic auth", async () => {
    expect(await checkProviderKey("assistant_langfuse", GOOD)).toMatchObject({ ok: false, refused: false, reason: expect.stringMatching(/public:secret/) });
    expect(seen).toEqual([]);
    expect(await checkProviderKey("assistant_langfuse", LF_GOOD)).toEqual({ ok: true, note: "Keys work" });
    expect(seen[0].url).toBe("https://cloud.langfuse.com/api/public/projects");
    expect(seen[0].headers.authorization).toMatch(/^Basic /);
  });

  it("only talks to Nylas's own US or EU address", async () => {
    process.env.NYLAS_API_URI = "https://evil.example.test";
    expect(await checkProviderKey("assistant_nylas", GOOD)).toMatchObject({ ok: false, refused: false });
    expect(seen).toEqual([]);
    process.env.NYLAS_API_URI = "https://api.eu.nylas.com";
    expect(await checkProviderKey("assistant_nylas", GOOD)).toEqual({ ok: true, note: "Key works · EU region" });
    delete process.env.NYLAS_API_URI;
  });

  it("never refuses a key on an answer it doesn't understand, an outage, a redirect or a busy vendor", async () => {
    for (const m of ["odd", "busy", "down", "moved"] as const) {
      mode = m;
      const r = await checkProviderKey("assistant_exa", GOOD);
      expect(r, m).toMatchObject({ ok: false, refused: false });
      if (!r.ok) expect(r.reason).not.toContain(GOOD);
    }
  });
});

describe("checking a self-hosted service", () => {
  it("says exactly which address to set when it isn't set, without calling anything", async () => {
    const r = await checkProviderKey("assistant_mem0", GOOD);
    expect(r).toMatchObject({ ok: false, refused: false, reason: expect.stringContaining("ASSISTANT_MEM0_URL") });
    expect(seen).toEqual([]);
  });

  it("pings the service's health address with the token and turns green when it answers", async () => {
    process.env.ASSISTANT_MEM0_URL = "https://mem0.example.test/";
    expect(await checkProviderKey("assistant_mem0", GOOD)).toEqual({ ok: true, note: "Mem0 is up" });
    expect(seen[0]).toMatchObject({ method: "GET", url: "https://mem0.example.test/health", headers: expect.objectContaining({ authorization: `Bearer ${GOOD}` }) });
    expect(await checkProviderKey("assistant_mem0", BAD)).toMatchObject({ ok: false, refused: true });
  });

  it("refuses plain http (except localhost outside production), names and passwords, and odd health paths", () => {
    const t = assistantTool("assistant_presidio")!;
    const at = (url: string, extra: Record<string, string> = {}) => serviceAddress(t, { ASSISTANT_PRESIDIO_URL: url, NODE_ENV: "test", ...extra });
    expect(at("https://presidio.example.test")).toEqual({ url: "https://presidio.example.test/health" });
    expect(at("http://127.0.0.1:5002")).toEqual({ url: "http://127.0.0.1:5002/health" });
    expect(at("http://127.0.0.1:5002", { NODE_ENV: "production" })).toHaveProperty("problem");
    expect(at("http://presidio.example.test")).toHaveProperty("problem");
    expect(at("https://user:pw@presidio.example.test")).toHaveProperty("problem");
    expect(at("https://presidio.example.test/?next=//evil")).toHaveProperty("problem");
    expect(at("https://presidio.example.test", { ASSISTANT_PRESIDIO_HEALTH_PATH: "//evil.example.test" })).toHaveProperty("problem");
    expect(at("https://presidio.example.test", { ASSISTANT_PRESIDIO_HEALTH_PATH: "/ready" })).toEqual({ url: "https://presidio.example.test/ready" });
  });

  it("shows where it runs, its licence and whether its address is set, never the address itself", () => {
    const info = Object.fromEntries(assistantInfo("assistant_presidio", { ASSISTANT_PRESIDIO_URL: "https://presidio.internal.example.test" })!);
    expect(info).toMatchObject({ "Runs on": "Our own server", Licence: "MIT", Address: "ASSISTANT_PRESIDIO_URL set" });
    expect(JSON.stringify(info)).not.toContain("internal.example.test");
  });
});

describe("connecting a key on the console", () => {
  it("is for the super admin only", async () => {
    await expect(C.setProviderKey(owner, meta, { key: "assistant_tavily", secret: GOOD, reason: "Assistant search" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(C.checkKey(owner, meta, { key: "assistant_tavily", secret: GOOD })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("saves a working key encrypted, keeps only the last four, records the check and audits it without the key", async () => {
    const r = await C.setProviderKey(admin, meta, { key: "assistant_tavily", secret: GOOD, reason: "Assistant search" });
    expect(r.ok).toBe(true);
    const k = await db<{ last4: string; check_ok: boolean; vault_ref: string }>(
      "select k.last4, k.check_ok, k.vault_ref from integrations.provider_keys k join integrations.providers p on p.id = k.provider_id where p.key = 'assistant_tavily' order by k.created_at desc limit 1");
    expect(k[0]).toMatchObject({ last4: "Ok42", check_ok: true });
    const audit = await db<{ row: string }>("select row_to_json(a)::text row from platform.audit_log a where a.action = 'key.connected' order by a.id desc limit 1");
    expect(audit[0].row).toContain("Tavily");
    expect(audit[0].row).not.toContain(GOOD);
    const p = (await withPlatform(PLATFORM_ACTOR, (q) => partners(q))).find((x) => x.key === "assistant_tavily")!;
    expect(p.mask).toBe("••••Ok42");
    expect(p.status).toBe("Healthy");
  });

  it("never saves a refused key", async () => {
    const r = await C.setProviderKey(admin, meta, { key: "assistant_asana", secret: BAD, reason: "Assistant tasks" });
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/Nothing was saved/) });
    expect(await db("select 1 from integrations.provider_keys k join integrations.providers p on p.id = k.provider_id where p.key = 'assistant_asana'")).toEqual([]);
  });

  it("saves a service token unchecked when the service address isn't set yet, and says what to set", async () => {
    const r = await C.setProviderKey(admin, meta, { key: "assistant_presidio", secret: GOOD, reason: "Privacy masking" });
    expect(r).toMatchObject({ ok: true, message: expect.stringContaining("ASSISTANT_PRESIDIO_URL") });
  });

  it("won't fake a rotation or a sync for an assistant tool", async () => {
    expect(await C.rotateKey(admin, meta, { key: "assistant_exa", reason: "Rotate" })).toMatchObject({ ok: false, error: expect.stringMatching(/Replace key/) });
    expect(await C.syncProviderNow(admin, meta, { key: "assistant_exa" })).toMatchObject({ ok: false, error: expect.stringMatching(/no balance to sync/) });
  });
});
