import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { invoke } from "@/platform/integrations/call";
import { DEFAULT_LIMITS, registerAdapter, unregisterAdapter } from "@/platform/integrations/catalog";
import { ProviderError } from "@/platform/integrations/errors";
import { Unsupported, type CalendarProvider } from "@/platform/integrations/ports";
import { setRuntimeClock } from "@/platform/integrations/runtime";
import { mockCalendar } from "@/platform/integrations/adapters/mock-calendar";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

/** One circuit breaker per provider: pause after repeated failures, fall back to the next provider or stored data, alert, then retry after a cool-down. */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
let t: string, owner: Actor;
const as = <T>(fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, fn);
const range = { from: "2026-12-07T09:00:00Z", to: "2026-12-07T17:00:00Z", durationMin: 30 };
const calls = { BrkA: 0, BrkB: 0 };
const failing = { BrkA: false, BrkB: false, unsupported: false };
const adapter = (key: "BrkA" | "BrkB"): CalendarProvider => ({ ...mockCalendar, async listAvailability() {
  calls[key]++;
  if (key === "BrkA" && failing.unsupported) throw new Unsupported("listAvailability");
  if (failing[key]) throw new ProviderError("server", `${key} 503`);
  return [{ start: key, end: key }];
} });
const state = async (key: string) => (await db<{ breaker: string; failures: number }>(`select s.breaker, s.failures from integrations.provider_state s
  join integrations.providers p on p.id = s.provider_id where p.key = $1`, [key]))[0];
let offset = 0;
const run = () => as((q) => invoke(q, "calendar", "listAvailability", [range], { fallback: async () => (stored ? [{ start: "stored", end: "stored" }] : null) }));
let stored = false;

beforeAll(async () => {
  for (const key of ["BrkA", "BrkB"] as const) {
    registerAdapter({ key, version: "1.0.0", flag: null, ownership: "platform", ports: { calendar: () => adapter(key) },
      limits: { ...DEFAULT_LIMITS, maxAttempts: 1, breakerAfter: 3, coolDownMs: 1000 }, creditCents: 0 });
    await db("insert into integrations.providers(key, display_name, category) values ($1,$1,'voice') on conflict do nothing", [key]);
  }
  t = await makeTenant();
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  await db("insert into integrations.routing(tenant_id, choices) values ($1, $2)", [t, { cal: "BrkA → BrkB" }]);
});
afterAll(() => { unregisterAdapter("BrkA"); unregisterAdapter("BrkB"); setRuntimeClock(); });
beforeEach(async () => {
  offset = 0; stored = false;
  setRuntimeClock({ sleep: async () => {}, now: () => Date.now() + offset });
  Object.assign(failing, { BrkA: false, BrkB: false, unsupported: false });
  calls.BrkA = 0; calls.BrkB = 0;
  await db(`update integrations.provider_state set breaker = 'closed', failures = 0, opened_at = null, window_count = 0, throttled_until = null
    where provider_id in (select id from integrations.providers where key in ('BrkA','BrkB'))`);
  await db("update integrations.providers set status = 'connected', paused = false where key in ('BrkA','BrkB')");
  await db("update admin.incidents set status = 'resolved' where title like 'Brk% is failing'");
});

describe("circuit breaker per provider", () => {
  it("pauses a provider after repeated failures and stops calling it", async () => {
    failing.BrkA = true;
    for (let i = 0; i < 3; i++) await run();
    expect(await state("BrkA")).toMatchObject({ breaker: "open" });
    const before = calls.BrkA;
    await run();
    expect(calls.BrkA).toBe(before);
  });

  it("falls back to the next provider while one is failing or paused", async () => {
    failing.BrkA = true;
    const r = await run();
    expect(r).toMatchObject({ providerKey: "BrkB", servedFrom: "provider", value: [{ start: "BrkB", end: "BrkB" }] });
  });

  it("falls back to stored data when every provider is down", async () => {
    failing.BrkA = true; failing.BrkB = true; stored = true;
    expect(await run()).toMatchObject({ servedFrom: "store", value: [{ start: "stored", end: "stored" }] });
    stored = false;
    await expect(run()).rejects.toThrow(/unavailable/i);
  });

  it("alerts the super admin once per trip", async () => {
    failing.BrkA = true;
    for (let i = 0; i < 5; i++) await run();
    expect((await db("select 1 from admin.incidents where title = 'BrkA is failing' and status <> 'resolved'")).length).toBe(1);
  });

  it("tries one call after the cool-down and closes the breaker on success", async () => {
    failing.BrkA = true;
    for (let i = 0; i < 3; i++) await run();
    failing.BrkA = false;
    await run();
    expect((await state("BrkA")).breaker).toBe("open"); // still cooling down: BrkB answered
    offset = 1500;
    const r = await run();
    expect(r.providerKey).toBe("BrkA");
    expect(await state("BrkA")).toMatchObject({ breaker: "closed", failures: 0 });
  });

  it("treats a provider paused in the console like an open breaker", async () => {
    await db("update integrations.providers set paused = true where key = 'BrkA'");
    const r = await run();
    expect(r.providerKey).toBe("BrkB");
    expect(calls.BrkA).toBe(0);
  });

  it("keeps breakers separate per provider", async () => {
    failing.BrkA = true;
    for (let i = 0; i < 3; i++) await run();
    expect((await state("BrkA")).breaker).toBe("open");
    expect(await state("BrkB")).toMatchObject({ breaker: "closed", failures: 0 });
  });

  it("doesn't count an operation the provider doesn't offer as a failure", async () => {
    failing.unsupported = true;
    for (let i = 0; i < 4; i++) await run();
    expect(await state("BrkA")).toMatchObject({ breaker: "closed", failures: 0 });
  });
});
