import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from "vitest";
import { randomUUID } from "node:crypto";
import * as AI from "@/platform/ai";
import type { AssistantModel, ModelRequest } from "@/platform/ai/model";
import { mockModel } from "@/platform/ai/adapters/mock";
import { anthropicModel } from "@/platform/ai/adapters/anthropic";
import { PURPOSES, setGatewayProviderForTests } from "@/platform/ai/gateway";
import { modelFailure } from "@/platform/integrations/llm";
import { setRuntimeClock } from "@/platform/integrations/runtime";
import { askJson } from "@/products/prove/research/llm-json";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser, seedPriceBook } from "../../../tests/helpers/fixtures";

/**
 * The AI gateway (AI layer map R4): every live model call runs through the provider runtime, so it is logged per
 * business and purpose, retried when the provider is busy, refused while paused or broken, and never charged when it fails.
 */

const meta = { ip: "203.0.113.9", userAgent: "vitest" };
const TRY_AGAIN = "The assistant couldn’t answer just now. Nothing was charged. Try again in a minute.";
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const credits = async (t: string) => (await db<{ b: number }>("select coalesce(sum(delta),0)::int b from billing.credit_ledger where tenant_id = $1", [t]))[0].b;
const calls = async (t: string) => db<{ operation: string; result: string; attempt: number }>(
  `select c.operation, c.result, c.attempt from integrations.provider_calls c join integrations.providers p on p.id = c.provider_id
   where p.key = $2 and c.tenant_id = $1 order by c.id`, [t, KEY]);
const resetProvider = () => db(`update integrations.provider_state set breaker = 'closed', failures = 0, opened_at = null, window_count = 0, throttled_until = null
  where provider_id = (select id from integrations.providers where key = $1)`, [KEY]).then(() =>
  db("update integrations.providers set paused = false, status = 'connected', last_error = null where key = $1", [KEY]));
const STATE = "select breaker, failures from integrations.provider_state where provider_id = (select id from integrations.providers where key = $1)";

/**
 * These tests trip the breaker and pause the model on purpose, so every purpose goes to this file's own provider row:
 * the real model providers' breakers are shared with other test files running at the same time.
 */
const KEY = `test_llm_${randomUUID().slice(0, 8)}` as const;

/** A live writer whose answers are scripted: an Error-like object to throw, or nothing for the demo answer. */
function live(script: (unknown | null)[] = []): AssistantModel & { seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return { engine: "live", seen, async generate(r) { seen.push(r); const next = script.shift(); if (next) throw next; return mockModel.generate(r); } };
}
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

/** A business with credits, one rep and one lead with a call note. */
async function business(label: string) {
  const t = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 50, 'seed', 'opening')", [t]);
  await db("insert into billing.accounts(tenant_id) values ($1)", [t]);
  const rep: Actor = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  const tag = randomUUID().slice(0, 8);
  const co = (await db<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry, city) values ($1,$2,'Gate Dental','Dental clinics','Austin, TX') returning id", [t, "c-" + tag]))[0].id;
  const ct = (await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title) values ($1,$2,$3,'Gina Gate','Owner') returning id", [t, co, "p-" + tag]))[0].id;
  const lead = (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id, stage) values ($1,$2,$3,$4,'contacted') returning id", [t, ct, co, rep.userId]))[0].id;
  await db("insert into sales.activities(tenant_id, lead_id, user_id, kind, outcome, notes) values ($1,$2,$3,'call','interested','Wants pricing in January')", [t, lead, rep.userId]);
  return { t, rep, lead };
}

let t: string, rep: Actor, lead: string;

beforeAll(async () => {
  await db("insert into integrations.providers(key, display_name, category) values ($1, 'Test model', 'ai')", [KEY]);
  setGatewayProviderForTests(KEY);
  await seedPriceBook();
  ({ t, rep, lead } = await business("Gateway"));
});
beforeEach(async () => { setRuntimeClock({ sleep: async () => {} }); await resetProvider(); });
afterEach(() => { AI.setModelForTests(null); setRuntimeClock(); });
afterAll(() => setGatewayProviderForTests(null));

describe("the AI gateway", () => {
  it("logs every live model call against the business and its purpose", async () => {
    const before = (await calls(t)).length;
    AI.setModelForTests(live());
    expect((await AI.prepareCall(rep, meta, { leadId: lead })).ok).toBe(true);
    expect((await calls(t)).slice(before)).toEqual([{ operation: "sales.brief", result: "ok", attempt: 1 }]);
  });

  it("gives the live writer a deadline signal it can pass to its HTTP call", async () => {
    const m = live(); AI.setModelForTests(m);
    await AI.prepareCall(rep, meta, { leadId: lead });
    expect(m.seen[0].signal).toBeInstanceOf(AbortSignal);
  });

  it("tries once more when the provider is overloaded, and charges once", async () => {
    const before = (await calls(t)).length, c0 = await credits(t);
    const m = live([httpError(529)]); AI.setModelForTests(m);
    expect((await AI.prepareCall(rep, meta, { leadId: lead })).ok).toBe(true);
    expect(m.seen).toHaveLength(2);
    expect((await calls(t)).slice(before).map((c) => c.result)).toEqual(["error", "ok"]);
    expect(await credits(t)).toBe(c0 - 1);
  });

  it("doesn't retry a refused key, stops calling the model and charges nothing", async () => {
    const c0 = await credits(t);
    const m = live([httpError(401)]); AI.setModelForTests(m);
    expect(await AI.prepareCall(rep, meta, { leadId: lead })).toEqual({ ok: false, error: TRY_AGAIN });
    expect(m.seen).toHaveLength(1);
    // A refused key opens the breaker at once, so the next request doesn't reach the provider at all.
    expect(await AI.prepareCall(rep, meta, { leadId: lead })).toEqual({ ok: false, error: TRY_AGAIN });
    expect(m.seen).toHaveLength(1);
    expect(await credits(t)).toBe(c0);
  });

  it("makes no model call while the super admin has paused the model", async () => {
    await db("update integrations.providers set paused = true where key = $1", [KEY]);
    const m = live(); AI.setModelForTests(m);
    expect(await AI.prepareCall(rep, meta, { leadId: lead })).toEqual({ ok: false, error: TRY_AGAIN });
    expect(m.seen).toHaveLength(0);
  });

  it("doesn't count an unusable answer (refused, cut off, off-schema) as a provider failure", async () => {
    const m = live([new Error("assistant stopped: refusal")]); AI.setModelForTests(m);
    expect(await AI.prepareCall(rep, meta, { leadId: lead })).toEqual({ ok: false, error: TRY_AGAIN });
    expect(m.seen).toHaveLength(1);
    const s = (await db<{ failures: number }>(STATE, [KEY]))[0];
    expect(s.failures).toBe(0);
  });

  it("leaves the demo writer off the provider log (no network, never charged)", async () => {
    const before = (await calls(t)).length;
    AI.setModelForTests(null);
    expect((await AI.prepareCall(rep, meta, { leadId: lead })).ok).toBe(true);
    expect(await calls(t)).toHaveLength(before);
  });

  it("keeps one business inside its share of the minute, so another business still gets answers (S-115)", async () => {
    const a = await business("Busy"), b = await business("Quiet");
    // Business A has already used its share: 30 calls in the last minute.
    await db(`insert into integrations.jobs(tenant_id, user_id, provider_key, operation, payload, status, max_attempts, started_at)
      select $1, null, $2, 'sales.brief', '{}', 'done', 2, now() from generate_series(1, 30)`, [a.t, KEY]);
    const m = live(); AI.setModelForTests(m);
    expect(await AI.prepareCall(a.rep, meta, { leadId: a.lead })).toEqual({ ok: false, error: TRY_AGAIN });
    expect(m.seen).toHaveLength(0);
    expect((await AI.prepareCall(b.rep, meta, { leadId: b.lead })).ok).toBe(true);
    expect(m.seen).toHaveLength(1);
  });

  it("doesn't let one person's long-running requests open the breaker for everyone (S-115)", async () => {
    const slow = () => Object.assign(new Error("aborted"), { name: "AbortError" });
    const x = await business("Slow");
    const m = live(Array.from({ length: 12 }, slow)); AI.setModelForTests(m);
    for (let i = 0; i < 6; i++) expect(await AI.prepareCall(x.rep, meta, { leadId: x.lead })).toEqual({ ok: false, error: TRY_AGAIN });
    expect(m.seen).toHaveLength(12); // every request reached the model and was tried twice: none was refused for its share
    const s = (await db<{ breaker: string; failures: number }>(STATE, [KEY]))[0];
    expect(s).toEqual({ breaker: "closed", failures: 0 });
  });

  it("logs only the failure kind, never a piece of the model's answer (S-116)", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const x = await business("Logs");
    const m = live([new SyntaxError(`Unexpected token in JSON at "Gina Gate wants pricing"`)]); AI.setModelForTests(m);
    expect(await AI.prepareCall(x.rep, meta, { leadId: x.lead })).toEqual({ ok: false, error: TRY_AGAIN });
    expect(m.seen).toHaveLength(1);
    const logged = log.mock.calls.flat().join(" ");
    log.mockRestore();
    expect(logged).toContain("[ai] brief failed");
    expect(logged).not.toContain("Gina");
  });

  it("knows a provider for every purpose", () => {
    for (const p of Object.values(PURPOSES)) expect(["assistant_llm", "research_llm"]).toContain(p.provider);
  });
});

describe("model failure kinds", () => {
  it("sorts provider answers into retry, stop and breaker kinds", () => {
    expect(modelFailure(httpError(401)).kind).toBe("auth");
    expect(modelFailure(httpError(403)).kind).toBe("auth");
    expect(modelFailure(httpError(429)).kind).toBe("rate_limited");
    expect(modelFailure(httpError(529)).kind).toBe("server");
    expect(modelFailure(httpError(500)).kind).toBe("server");
    expect(modelFailure(httpError(400)).kind).toBe("bad_request");
    expect(modelFailure(Object.assign(new Error("x"), { name: "APIConnectionError" })).kind).toBe("network");
    expect(modelFailure(new TypeError("fetch failed")).kind).toBe("network");
    expect(modelFailure(Object.assign(new Error("x"), { name: "TimeoutError" })).kind).toBe("timeout");
    expect(modelFailure(httpError(302)).kind).toBe("bad_request");
  });

  it("reads retry-after, capped at a minute", () => {
    expect(modelFailure(Object.assign(httpError(429), { headers: new Headers({ "retry-after": "5" }) })).retryAfterMs).toBe(5000);
    expect(modelFailure(Object.assign(httpError(429), { headers: new Headers({ "retry-after": "600" }) })).retryAfterMs).toBe(60_000);
  });
});

describe("live writer adapter and the deadline", () => {
  it("stops waiting when the gateway's signal fires", async () => {
    const hang = ((_u: unknown, init?: RequestInit) => new Promise<Response>((_, rej) => init?.signal?.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))))) as typeof fetch;
    const ac = new AbortController();
    const p = anthropicModel({ apiKey: "k", fetch: hang }).generate({ task: "brief", prompt: { system: "s", user: "u" }, facts: null as never, signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toThrow();
  });
});

describe("research model calls through the gateway", () => {
  const llm = { base_url: "https://llm.example/v1", api_key: "k", model: "m", embedding_model: "e" };
  /** A research endpoint that answers each request with the next scripted status (200 = a JSON answer). */
  const endpoint = (statuses: number[]) => {
    const seen: RequestInit[] = [];
    const h = async (_u: string, init: RequestInit) => {
      seen.push(init);
      const status = statuses.shift() ?? 200;
      const body = { choices: [{ message: { content: JSON.stringify({ ok: true }) } }], usage: { total_tokens: 42 } };
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    };
    return { h, seen };
  };
  const research = async (t: string) => db<{ operation: string; result: string }>(
    `select c.operation, c.result from integrations.provider_calls c join integrations.providers p on p.id = c.provider_id
     where p.key = $2 and c.tenant_id = $1 order by c.id`, [t, KEY]);

  it("logs the call against the business and purpose, with a deadline signal on the request", async () => {
    const x = await business("Research log");
    const e = endpoint([200]);
    expect((await askJson(llm, "s", "u", e.h, {}, { tenantId: x.t, userId: null, purpose: "research.use_case" })).json).toEqual({ ok: true });
    expect(await research(x.t)).toEqual([{ operation: "research.use_case", result: "ok" }]);
    expect(e.seen[0].signal).toBeInstanceOf(AbortSignal);
  });

  it("retries a busy provider once, and stops calling after a refused key", async () => {
    const x = await business("Research retry");
    const busy = endpoint([503, 200]);
    expect((await askJson(llm, "s", "u", busy.h, {}, { tenantId: x.t, userId: null, purpose: "research.panel_plan" })).json).toEqual({ ok: true });
    expect(busy.seen).toHaveLength(2);
    const refused = endpoint([401]);
    await expect(askJson(llm, "s", "u", refused.h, {}, { tenantId: x.t, userId: null, purpose: "research.panel_plan" })).rejects.toThrow();
    await expect(askJson(llm, "s", "u", refused.h, {}, { tenantId: x.t, userId: null, purpose: "research.panel_plan" })).rejects.toThrow();
    expect(refused.seen).toHaveLength(1); // the breaker opened on the refused key, so the second call never left
  });

  it("doesn't let one business's refused requests open the breaker everyone shares (S-117)", async () => {
    const x = await business("Research 400");
    for (let i = 0; i < 6; i++)
      await expect(askJson(llm, "s", "u", endpoint([400, 400]).h, {}, { tenantId: x.t, userId: null, purpose: "research.personas" })).rejects.toThrow();
    const s = (await db<{ breaker: string; failures: number }>(STATE, [KEY]))[0];
    expect(s).toEqual({ breaker: "closed", failures: 0 });
  });

  it("counts an unreachable endpoint as an outage, and tries it again (S-119)", async () => {
    const x = await business("Research down");
    let n = 0;
    const down = async () => { n++; throw new TypeError("fetch failed"); };
    await expect(askJson(llm, "s", "u", down, {}, { tenantId: x.t, userId: null, purpose: "research.use_case" })).rejects.toThrow();
    expect(n).toBe(2);
    expect((await research(x.t)).map((c) => c.result)).toEqual(["error", "error"]);
  });
});
