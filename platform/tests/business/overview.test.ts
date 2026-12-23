import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import { activity, dashboard, team, member } from "@/platform/business/overview";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser, seedPriceBook } from "../../../tests/helpers/fixtures";

const db = (sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, (q) => q.query(sql, args));
let t: string, owner: string, other: string;

beforeAll(async () => {
  await seedPriceBook();
  t = await makeTenant("View Co " + randomUUID().slice(0, 4));
  owner = await makeUser(t, "owner");
  other = await makeTenant("Other View " + randomUUID().slice(0, 4));
  await db(`insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, metadata) values
    ($1, $2, 'owner', 'settings.changed', '{"label":"Settings changed","field":"Logo"}'),
    ($1, $3, 'super_admin', 'routing.changed', '{"label":"Routing changed","field":"Contact data","before":"Apollo","after":"Lusha"}'),
    ($1, null, 'system', 'routing.failover_started', '{"field":"Contact data","before":"Apollo","after":"Lusha"}'),
    ($1, $3, 'super_admin', 'business.suspended', '{"field":"Status","before":"Active","after":"Suspended"}'),
    ($4, null, 'owner', 'settings.changed', '{"label":"Other business"}')`, [t, owner, PLATFORM_ACTOR.userId, other]);
});
const asOwner = <T>(fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ tenantId: t, userId: owner, role: "owner" }, fn);

describe("owner activity", () => {
  it("never shows data provider names from platform-side entries", async () => {
    const rows = await asOwner((q) => activity(q, t));
    const text = JSON.stringify(rows);
    expect(text).not.toMatch(/Apollo|Lusha/);
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(["Settings changed", "Business suspended"]));
    expect(rows.find((r) => r.action === "Business suspended")!.who).toBe("Prove and Launch staff");
  });

  it("shows only this business, even when asked for another", async () => {
    const rows = await asOwner((q) => activity(q, other));
    expect(rows).toEqual([]);
  });
});

describe("owner team view", () => {
  it("lists active people and live invites, and finds neither from another business", async () => {
    const s = await makeUser(t, "sales");
    const outsider = await makeUser(other, "sales");
    const r = await asOwner((q) => team(q, t));
    expect(r.rows.map((x) => x.id)).toEqual(expect.arrayContaining([owner, s]));
    expect(await asOwner((q) => member(q, t, outsider))).toBeNull();
    expect(await asOwner((q) => member(q, t, "not-a-uuid"))).toBeNull();
  });
});

describe("owner dashboard", () => {
  it("greets the owner and keeps platform-side provider names out of recent activity", async () => {
    const d = await asOwner((q) => dashboard(q, t, owner));
    expect(d.me).not.toBe("");
    expect(d.activity.length).toBeLessThanOrEqual(6);
    expect(JSON.stringify(d)).not.toMatch(/Apollo|Lusha/);
  });
});
