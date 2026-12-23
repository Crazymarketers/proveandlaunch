import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as Conn from "@/platform/integrations/connections";
import { getAdapter, registerAdapter, unregisterAdapter, DEFAULT_LIMITS } from "@/platform/integrations/catalog";
import { mockCalendar } from "@/platform/integrations/adapters/mock-calendar";
import { ProviderError } from "@/platform/integrations/errors";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

/** Each business's own accounts (calendar, phone system, sequencer): OAuth tokens encrypted per business, refreshed server-side. */
const KEY = "TestCalendar";
let refreshes = 0;
let refreshFails: false | "auth" | "server" = false;
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
let a: string, b: string, ownerA: Actor, ownerB: Actor, salesA: Actor, mktA: Actor;
const as = <T>(actor: Actor, fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" }, fn);
const save = (actor: Actor, token: string, expiresInMs = 3600_000) => as(actor, (q) => Conn.saveConnection(q, actor, {
  providerKey: KEY, accountLabel: "Front desk calendar", accessToken: token, refreshToken: "refresh-" + token, expiresAt: new Date(Date.now() + expiresInMs), scopes: ["calendar.events"] }));

beforeAll(async () => {
  registerAdapter({
    key: KEY, version: "1.0.0", flag: null, ownership: "tenant", ports: { calendar: () => mockCalendar }, limits: DEFAULT_LIMITS, creditCents: 0,
    oauth: {
      async refresh(refreshToken) {
        refreshes++;
        await new Promise((r) => setTimeout(r, 50));
        if (refreshFails) throw new ProviderError(refreshFails, refreshFails === "auth" ? "invalid_grant" : "provider down");
        return { accessToken: "fresh-" + refreshToken, refreshToken, expiresAt: new Date(Date.now() + 3600_000) };
      },
    },
  });
  a = await makeTenant(); b = await makeTenant();
  ownerA = { userId: await makeUser(a, "owner"), tenantId: a, role: "owner" };
  ownerB = { userId: await makeUser(b, "owner"), tenantId: b, role: "owner" };
  salesA = { userId: await makeUser(a, "sales"), tenantId: a, role: "sales" };
  mktA = { userId: await makeUser(a, "marketing_lead"), tenantId: a, role: "marketing_lead" };
});
afterAll(() => unregisterAdapter(KEY));
beforeEach(() => { refreshes = 0; refreshFails = false; });

describe("per-business account tokens", () => {
  it("keeps one business's tokens out of another's reach", async () => {
    await save(ownerA, "token-a");
    expect(await as(ownerB, (q) => Conn.listConnections(q))).toEqual([]);
    expect(await as(ownerB, async (q) => (await q.query("select count(*)::int n from integrations.tenant_connections")).rows[0].n)).toBe(0);
    expect(await as(ownerA, (q) => Conn.listConnections(q))).toHaveLength(1);
  });

  it("stores tokens only encrypted", async () => {
    await save(ownerA, "token-plain-check");
    const [row] = await db<{ access_ct: string; refresh_ct: string }>("select access_ct, refresh_ct from integrations.tenant_connections where tenant_id = $1", [a]);
    expect(row.access_ct.startsWith("v1.")).toBe(true);
    expect(row.access_ct).not.toContain("token-plain-check");
    expect(row.refresh_ct).not.toContain("token-plain-check");
  });

  it("won't decrypt a token copied into another business's row", async () => {
    await save(ownerA, "token-a2");
    await save(ownerB, "token-b2");
    await db(`update integrations.tenant_connections set access_ct = (select access_ct from integrations.tenant_connections where tenant_id = $1 and provider_key = $3)
      where tenant_id = $2 and provider_key = $3`, [a, b, KEY]);
    await expect(as(ownerB, (q) => Conn.accessToken(q, KEY))).rejects.toThrow();
    expect(await as(ownerA, (q) => Conn.accessToken(q, KEY))).toBe("token-a2");
  });

  it("never returns a token in anything a page can receive", async () => {
    const s = await save(ownerA, "token-secret-xyz");
    const list = await as(ownerA, (q) => Conn.listConnections(q));
    expect(Object.keys(s).sort()).toEqual(["accountLabel", "expiresAt", "id", "providerKey", "scopes", "status"]);
    expect(JSON.stringify([s, list])).not.toMatch(/token-secret-xyz|refresh-token/);
  });

  it("refreshes a token about to expire, once, even when two requests ask at the same time", async () => {
    await save(ownerA, "token-old", 60_000);
    const [x, y] = await Promise.all([as(ownerA, (q) => Conn.accessToken(q, KEY)), as(ownerA, (q) => Conn.accessToken(q, KEY))]);
    expect(refreshes).toBe(1);
    expect(x).toBe("fresh-refresh-token-old");
    expect(y).toBe("fresh-refresh-token-old");
  });

  it("marks the account for reconnect, audits and tells the console when refresh fails", async () => {
    await save(ownerA, "token-dying", 60_000);
    refreshFails = "auth";
    const err = await as(ownerA, (q) => Conn.accessToken(q, KEY)).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe("auth");
    expect((await as(ownerA, (q) => Conn.listConnections(q)))[0].status).toBe("needs_reconnect");
    expect((await db("select 1 from platform.audit_log where tenant_id = $1 and action = 'integration.connection_expired'", [a])).length).toBe(1);
    expect((await db("select payload from platform.events_outbox where tenant_id = $1 and type = 'integration.connection_expired'", [a]))[0].payload).toEqual({ providerKey: KEY });
  });

  it("keeps the account connected when a refresh fails for a passing reason", async () => {
    await save(ownerB, "token-blip", 60_000);
    refreshFails = "server";
    const err = await as(ownerB, (q) => Conn.accessToken(q, KEY)).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).not.toBe("auth");
    expect((await as(ownerB, (q) => Conn.listConnections(q)))[0].status).toBe("active");
    expect((await db("select 1 from platform.audit_log where tenant_id = $1 and action = 'integration.connection_expired'", [b])).length).toBe(0);
  });

  it("lets only an owner connect or disconnect an account, and audits both", async () => {
    await expect(save(salesA, "t")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(save(mktA, "t")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(as(salesA, (q) => Conn.disconnect(q, salesA, KEY))).rejects.toBeInstanceOf(ForbiddenError);
    await save(ownerA, "token-to-drop");
    await as(ownerA, (q) => Conn.disconnect(q, ownerA, KEY));
    const [row] = await db<{ status: string; access_ct: string; refresh_ct: string | null }>("select status, access_ct, refresh_ct from integrations.tenant_connections where tenant_id = $1", [a]);
    expect(row).toEqual({ status: "disconnected", access_ct: "", refresh_ct: null });
    await expect(as(ownerA, (q) => Conn.accessToken(q, KEY))).rejects.toBeInstanceOf(ProviderError);
    expect((await db("select action from platform.audit_log where tenant_id = $1 and action in ('integration.connected','integration.disconnected')", [a])).length).toBeGreaterThanOrEqual(2);
  });

  it("only accepts accounts for providers that business accounts exist for", async () => {
    await expect(as(ownerA, (q) => Conn.saveConnection(q, ownerA, { providerKey: "Apollo", accountLabel: "x", accessToken: "t", scopes: [] }))).rejects.toThrow();
    expect(getAdapter(KEY)?.ownership).toBe("tenant");
  });

  it("is server-only", () => {
    expect(readFileSync(join(__dirname, "../../integrations/connections.ts"), "utf8").replace(/^(\s*(\/\*[\s\S]*?\*\/|\/\/[^\n]*))*\s*/, "").startsWith('import "server-only";')).toBe(true);
  });
});
