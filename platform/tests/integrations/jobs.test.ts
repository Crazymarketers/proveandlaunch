import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { invoke, queueWork } from "@/platform/integrations/call";
import { DEFAULT_LIMITS, registerAdapter, unregisterAdapter } from "@/platform/integrations/catalog";
import { saveConnection } from "@/platform/integrations/connections";
import { ProviderError } from "@/platform/integrations/errors";
import { drain, setRuntimeClock } from "@/platform/integrations/runtime";
import type { CalendarProvider, CallOpts } from "@/platform/integrations/ports";
import { mockCalendar } from "@/platform/integrations/adapters/mock-calendar";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

/** Every provider call runs as a job: the provider's own rate limit, a timeout per attempt, retries with backoff. */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
let t: string, other: string, owner: Actor, otherOwner: Actor;
const as = <T>(actor: Actor, fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: "owner" }, fn);
const route = (tenant: string, choices: Record<string, string>) => db(`insert into integrations.routing(tenant_id, choices) values ($1, $2)
  on conflict (tenant_id) do update set choices = excluded.choices`, [tenant, choices]);
const reset = (key: string) => db(`update integrations.provider_state set breaker = 'closed', failures = 0, opened_at = null, window_start = now(), window_count = 0, throttled_until = null
  where provider_id = (select id from integrations.providers where key = $1)`, [key]);

let behaviour: (o: CallOpts) => Promise<{ start: string; end: string }[]> = async () => [];
const seenTokens: string[] = [];
const testCal = (): CalendarProvider => ({ ...mockCalendar, listAvailability: (_p, o) => behaviour(o) });
const range = { from: "2026-12-07T09:00:00Z", to: "2026-12-07T17:00:00Z", durationMin: 30 };

beforeAll(async () => {
  registerAdapter({ key: "JobCal", version: "1.0.0", flag: null, ownership: "platform", ports: { calendar: testCal },
    limits: { ...DEFAULT_LIMITS, perMinute: 2, timeoutMs: 50, maxAttempts: 3, budgetMs: 15_000 }, creditCents: 0 });
  registerAdapter({ key: "TokenCal", version: "1.0.0", flag: null, ownership: "tenant",
    ports: { calendar: () => ({ ...mockCalendar, listAvailability: async (_p, o) => { seenTokens.push(o.token ?? "none"); return []; } }) }, limits: DEFAULT_LIMITS, creditCents: 0 });
  for (const k of ["JobCal", "TokenCal"]) await db("insert into integrations.providers(key, display_name, category) values ($1,$1,'voice') on conflict do nothing", [k]);
  t = await makeTenant(); other = await makeTenant();
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  otherOwner = { userId: await makeUser(other, "owner"), tenantId: other, role: "owner" };
});
afterAll(() => { unregisterAdapter("JobCal"); unregisterAdapter("TokenCal"); setRuntimeClock(); });
afterEach(() => setRuntimeClock());

describe("provider calls as jobs", () => {
  it("runs every operation as a job with its provider's own limits", async () => {
    await route(t, { cal: "JobCal" }); await reset("JobCal");
    behaviour = async () => [{ start: "a", end: "b" }];
    const since = (await db<{ n: Date }>("select clock_timestamp() n"))[0].n;
    const r1 = await as(owner, (q) => invoke(q, "calendar", "listAvailability", [range]));
    expect(r1).toEqual({ value: [{ start: "a", end: "b" }], providerKey: "JobCal", servedFrom: "provider" });
    await as(owner, (q) => invoke(q, "calendar", "listAvailability", [range]));
    const err = await as(owner, (q) => invoke(q, "calendar", "listAvailability", [range])).catch((e) => e);
    expect(err.message).toMatch(/unavailable/i);
    const jobs = await db<{ status: string; tenant_id: string }>("select status, tenant_id from integrations.jobs where provider_key = 'JobCal' and created_at >= $1 order by id", [since]);
    expect(jobs.map((j) => j.status)).toEqual(["done", "done", "failed"]);
    expect(jobs.every((j) => j.tenant_id === t)).toBe(true);
    const last = await db<{ result: string }>("select result from integrations.provider_calls where tenant_id = $1 order by id desc limit 1", [t]);
    expect(last[0].result).toBe("rate_limited");
  });

  it("backs off exponentially between retries", async () => {
    await route(t, { cal: "JobCal" }); await reset("JobCal");
    const sleeps: number[] = [];
    setRuntimeClock({ sleep: async (ms) => { sleeps.push(ms); } });
    let n = 0;
    behaviour = async () => { if (++n < 3) throw new ProviderError("server", "busy"); return []; };
    await as(owner, (q) => invoke(q, "calendar", "listAvailability", [range]));
    expect(n).toBe(3);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[0]).toBeGreaterThanOrEqual(250); expect(sleeps[0]).toBeLessThan(350);
    expect(sleeps[1]).toBeGreaterThanOrEqual(500); expect(sleeps[1]).toBeLessThan(600);
  });

  it("aborts a call that runs past its timeout", async () => {
    await route(t, { cal: "JobCal" }); await reset("JobCal");
    setRuntimeClock({ sleep: async () => {} });
    const signals: AbortSignal[] = [];
    behaviour = (o) => { signals.push(o.signal); return new Promise((_, rej) => o.signal.addEventListener("abort", () => rej(new Error("aborted")))); };
    await expect(as(owner, (q) => invoke(q, "calendar", "listAvailability", [range]))).rejects.toThrow();
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((s) => s.aborted)).toBe(true);
    const r = await db<{ result: string }>("select result from integrations.provider_calls where tenant_id = $1 order by id desc limit 1", [t]);
    expect(r[0].result).toBe("timeout");
  });

  it("passes each business its own account token, never another business's", async () => {
    await route(t, { cal: "TokenCal" }); await route(other, { cal: "TokenCal" });
    for (const [actor, tok] of [[owner, "tok-t"], [otherOwner, "tok-other"]] as const)
      await as(actor, (q) => saveConnection(q, actor, { providerKey: "TokenCal", accountLabel: "Cal", accessToken: tok, scopes: [] }));
    seenTokens.length = 0;
    await as(owner, (q) => invoke(q, "calendar", "listAvailability", [range]));
    await as(otherOwner, (q) => invoke(q, "calendar", "listAvailability", [range]));
    expect(seenTokens).toEqual(["tok-t", "tok-other"]);
  });

  it("uses the demo adapter when the business's route has no live provider", async () => {
    await route(t, { cal: "Nobody" });
    const r = await as(owner, (q) => invoke(q, "calendar", "listAvailability", [range]));
    expect(r.servedFrom).toBe("mock");
    expect(r.value.length).toBeGreaterThan(0);
  });

  it("queues work nobody waits on and retries it later", async () => {
    await as(owner, (q) => queueWork(q, { port: "outreach", op: "getActivity", providerKey: "JobCal", payload: { leadId: "l1" } }));
    const [job] = await db<{ id: string; tenant_id: string; payload: Record<string, unknown> }>("select id, tenant_id, payload from integrations.jobs where operation = 'outreach.getActivity' order by id desc limit 1");
    expect(job.tenant_id).toBe(t);
    expect(job.payload).toMatchObject({ leadId: "l1" });
    await drain({ "outreach.getActivity": async () => { throw new Error("provider busy"); } }, 5);
    const [after] = await db<{ status: string; due: boolean }>("select status, run_after > now() due from integrations.jobs where id = $1", [job.id]);
    expect(after).toEqual({ status: "queued", due: true });
  });
});
