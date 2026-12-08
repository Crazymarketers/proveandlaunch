import { describe, it, expect, beforeAll } from "vitest";
import { authorize } from "@/shared/security/guard";
import { createSession } from "@/modules/identity/sessions";
import { ForbiddenError, UnauthenticatedError } from "@/modules/identity/errors";
import { makeTenant, makeUser, PLATFORM_ACTOR } from "../helpers/fixtures";
import { withPlatform } from "@/shared/db/tenant";

const meta = { ip: "203.0.113.7", userAgent: "vitest" };
let tenant: string, owner: string, admin: string, ownerToken: string, adminToken: string;

beforeAll(async () => {
  tenant = await makeTenant();
  owner = await makeUser(tenant, "owner");
  admin = await makeUser(null, "super_admin");
  ownerToken = (await createSession(owner, { ...meta, mfaPassed: true })).token;
  adminToken = (await createSession(admin, { ...meta, mfaPassed: true })).token;
});

describe("authorize (used by requireActor on every page and server action)", () => {
  it("no token is unauthenticated", async () => {
    await expect(authorize(undefined, "platform.console", meta)).rejects.toBeInstanceOf(UnauthenticatedError);
  });

  it("a revoked or unknown token is unauthenticated", async () => {
    await expect(authorize("not-a-token", "business.read_own", meta)).rejects.toBeInstanceOf(UnauthenticatedError);
  });

  it("returns the actor when the permission holds", async () => {
    expect(await authorize(adminToken, "platform.console", meta)).toMatchObject({ userId: admin, role: "super_admin", tenantId: null });
    expect(await authorize(ownerToken, "team.manage", meta)).toMatchObject({ userId: owner, role: "owner", tenantId: tenant });
  });

  it("an owner calling a console action is forbidden, and it's recorded as a security signal and in the audit log", async () => {
    await expect(authorize(ownerToken, "platform.console", meta)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(authorize(ownerToken, "integrations.manage", meta)).rejects.toBeInstanceOf(ForbiddenError);
    const { alerts, audits } = await withPlatform(PLATFORM_ACTOR, async (q) => ({
      alerts: (await q.query("select * from admin.security_alerts where kind='failed_permission_check' and detail->>'userId'=$1", [owner])).rows,
      audits: (await q.query("select * from platform.audit_log where action='security.permission_denied' and actor_user_id=$1", [owner])).rows,
    }));
    expect(alerts).toHaveLength(1);
    expect(alerts[0].detail.count).toBe(2);
    expect(alerts[0].tenant_id).toBe(tenant);
    expect(audits).toHaveLength(2);
    expect(audits[0].ip).toBe(meta.ip);
  });

  it("a tenant user can't read alerts even after raising one", async () => {
    const sales = await makeUser(tenant, "sales_rep");
    const token = (await createSession(sales, { ...meta, mfaPassed: true })).token;
    await expect(authorize(token, "audit.read_all", meta)).rejects.toBeInstanceOf(ForbiddenError);
    const { withTenant } = await import("@/shared/db/tenant");
    const rows = await withTenant({ tenantId: tenant, userId: sales, role: "sales_rep" }, async (q) =>
      (await q.query("select * from admin.security_alerts")).rows);
    expect(rows).toHaveLength(0);
  });
});
