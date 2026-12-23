import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as C from "@/platform/admin/commands";
import * as I from "@/platform/integrations";
import { DEFAULT_LIMITS, registerAdapter, unregisterAdapter } from "@/platform/integrations/catalog";
import { hasLiveAdapter, providerHealth } from "@/platform/integrations/live";
import { mockCalendar } from "@/platform/integrations/adapters/mock-calendar";
import { ProviderError } from "@/platform/integrations/errors";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

/** The super admin Integrations screen tells the truth for every registered provider, not just Apollo. */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const meta = { ip: "203.0.113.9", userAgent: "vitest" };
let t: string, rep: string, admin: Actor, owner: Actor;
let fail = false, calls = 0;
const range = { from: "2026-12-07T09:00:00Z", to: "2026-12-07T17:00:00Z", durationMin: 30 };
const flagBefore = process.env.HEALTH_ADAPTER;

beforeAll(async () => {
  process.env.HEALTH_ADAPTER = "live";
  registerAdapter({ key: "HealthCal", version: "2.3.0", flag: "HEALTH_ADAPTER", ownership: "platform",
    ports: { calendar: () => ({ ...mockCalendar, async listAvailability() { calls++; if (fail) throw new ProviderError("server", "HealthCal 503"); return []; } }) },
    limits: { ...DEFAULT_LIMITS, maxAttempts: 1, breakerAfter: 100 }, creditCents: 0 });
  await db("insert into integrations.providers(key, display_name, category) values ('HealthCal','HealthCal','voice') on conflict do nothing");
  t = await makeTenant();
  rep = await makeUser(t, "sales");
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  await db("insert into integrations.routing(tenant_id, choices) values ($1, $2)", [t, { cal: "HealthCal" }]);
});
afterAll(() => { unregisterAdapter("HealthCal"); process.env.HEALTH_ADAPTER = flagBefore; });

const listAvail = () => withTenant({ tenantId: t, userId: rep, role: "sales" }, (q) => I.calendar.listAvailability(q, range));

describe("console integrations for every registered provider", () => {
  it("shows real status, call counts and recent errors for any live provider", async () => {
    await listAvail();
    fail = true;
    await listAvail().catch(() => undefined);
    fail = false;
    const h = await withPlatform(PLATFORM_ACTOR, (q) => providerHealth(q, "HealthCal"));
    expect(h.live).toBe(true);
    expect(Number(h.calls)).toBeGreaterThanOrEqual(2);
    expect(h.errors24h).toBeGreaterThanOrEqual(1);
    expect(h.recentErrors[0]).toMatchObject({ error: "HealthCal 503", tenantId: t });
    expect(hasLiveAdapter("HealthCal")).toBe(true);
    expect(hasLiveAdapter("Trigify")).toBe(false);
  });

  it("stops calls to a provider paused on the console, and resumes them", async () => {
    expect(await C.setProviderPaused(admin, meta, { key: "HealthCal", paused: true, reason: "Testing the pause button" })).toMatchObject({ ok: true });
    calls = 0;
    await expect(listAvail()).rejects.toThrow(/unavailable/i);
    expect(calls).toBe(0);
    expect(await C.setProviderPaused(admin, meta, { key: "HealthCal", paused: false })).toMatchObject({ ok: true });
    await listAvail();
    expect(calls).toBe(1);
  });

  it("lets only the super admin pause a provider", async () => {
    await expect(C.setProviderPaused(owner, meta, { key: "HealthCal", paused: true, reason: "Not allowed here" })).rejects.toBeInstanceOf(ForbiddenError);
  });
});
