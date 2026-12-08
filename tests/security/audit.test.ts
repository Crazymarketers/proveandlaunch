import { describe, it, expect, beforeAll } from "vitest";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { withTenant, withPlatform } from "@/shared/db/tenant";
import { twoTenants, PLATFORM_ACTOR } from "../helpers/fixtures";

let t: Awaited<ReturnType<typeof twoTenants>>;
beforeAll(async () => { t = await twoTenants(); });
const ctxA = () => ({ tenantId: t.a, userId: t.ownerA, role: "owner" as const });

describe("audit log", () => {
  it("writes actor, tenant, action, reason and ip, taking the actor from the signed context", async () => {
    const id = await withTenant(ctxA(), (q) =>
      audit(q, { action: "team.role_changed", targetType: "user", targetId: "u1", reason: "Promoted", ip: "203.0.113.9", userAgent: "vitest" }));
    const row = await withPlatform(PLATFORM_ACTOR, async (q) =>
      (await q.query("select * from platform.audit_log where id = $1", [id])).rows[0]);
    expect(row).toMatchObject({ tenant_id: t.a, actor_user_id: t.ownerA, actor_role: "owner", action: "team.role_changed", reason: "Promoted", ip: "203.0.113.9" });
  });

  it("records platform actions with no tenant, or against a named tenant", async () => {
    const id = await withPlatform(PLATFORM_ACTOR, (q) => audit(q, { action: "business.suspended", tenantId: t.b, reason: "Unpaid" }));
    const row = await withPlatform(PLATFORM_ACTOR, async (q) => (await q.query("select * from platform.audit_log where id=$1", [id])).rows[0]);
    expect(row).toMatchObject({ tenant_id: t.b, actor_role: "super_admin", actor_user_id: PLATFORM_ACTOR.userId });
  });

  it("a tenant can't write an audit row for another tenant", async () => {
    await expect(withTenant(ctxA(), (q) => audit(q, { action: "test.cross_tenant", tenantId: t.b }))).rejects.toThrow(/row-level security/);
  });

  it("the app can't update or delete audit rows", async () => {
    await expect(withPlatform(PLATFORM_ACTOR, (q) => q.query("update platform.audit_log set action = 'changed'"))).rejects.toThrow(/permission denied/);
    await expect(withPlatform(PLATFORM_ACTOR, (q) => q.query("delete from platform.audit_log"))).rejects.toThrow(/permission denied/);
  });

  it("rolls back with the change, together with its event", async () => {
    const marker = "test.rollback_" + Math.floor(Math.random() * 1e9);
    await expect(withTenant(ctxA(), async (q) => {
      await audit(q, { action: marker });
      await publish(q, { type: "user.role_changed", payload: { userId: "u", from: "sales_rep", to: "co_admin_marketing" } });
      throw new Error("boom");
    })).rejects.toThrow("boom");
    const n = await withPlatform(PLATFORM_ACTOR, async (q) =>
      (await q.query("select count(*)::int n from platform.audit_log where action=$1", [marker])).rows[0].n);
    expect(n).toBe(0);
  });

  it("tenant A can't read B's audit rows", async () => {
    const rows = await withTenant(ctxA(), async (q) => (await q.query("select distinct tenant_id from platform.audit_log")).rows);
    expect(rows.every((r) => r.tenant_id === t.a)).toBe(true);
  });

  it("refuses an action name that isn't dotted lowercase", async () => {
    await expect(withTenant(ctxA(), (q) => audit(q, { action: "Drop table; --" }))).rejects.toThrow();
  });
});

describe("events outbox", () => {
  it("stores a typed event with the actor and tenant from the context", async () => {
    const id = await withTenant(ctxA(), (q) => publish(q, { type: "user.invited", payload: { email: "new@example.test", role: "sales_rep" } }));
    const row = await withPlatform(PLATFORM_ACTOR, async (q) => (await q.query("select * from platform.events_outbox where id=$1", [id])).rows[0]);
    expect(row).toMatchObject({ type: "user.invited", tenant_id: t.a, actor_user_id: t.ownerA, published_at: null });
    expect(row.payload).toEqual({ email: "new@example.test", role: "sales_rep" });
  });

  it("a tenant can't read the outbox", async () => {
    const rows = await withTenant(ctxA(), async (q) => (await q.query("select * from platform.events_outbox")).rows);
    expect(rows).toHaveLength(0);
  });
});
