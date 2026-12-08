import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { TENANT_ROLES } from "@/modules/identity/permissions";
import { makeTenant, makeUser, PLATFORM_ACTOR } from "../helpers/fixtures";

const insertUser = (tenantId: string | null, role: string) =>
  withPlatform(PLATFORM_ACTOR, (q) =>
    q.query("insert into identity.users(tenant_id, email, name, role, password_hash, status) values ($1,$2,'T',$3,'x','active')",
      [tenantId, `r-${randomUUID().slice(0, 8)}@example.test`, role]));

describe("roles in the database", () => {
  it("accepts every tenant role inside a business", async () => {
    const t = await makeTenant();
    for (const r of TENANT_ROLES) await expect(insertUser(t, r)).resolves.toBeTruthy();
  });

  it("rejects the retired roles and unknown roles", async () => {
    const t = await makeTenant();
    for (const r of ["cmo", "sales", "admin", ""]) await expect(insertUser(t, r)).rejects.toThrow(/check constraint/);
  });

  it("keeps platform staff outside every business, and business roles inside one", async () => {
    const t = await makeTenant();
    await expect(insertUser(null, "specialist")).resolves.toBeTruthy();
    await expect(insertUser(t, "specialist")).rejects.toThrow(/users_tenant_matches_role/);
    await expect(insertUser(t, "super_admin")).rejects.toThrow(/users_tenant_matches_role/);
    await expect(insertUser(null, "sales_rep")).rejects.toThrow(/users_tenant_matches_role/);
  });

  it("invitations can be for any business role except platform staff", async () => {
    const t = await makeTenant();
    const owner = await makeUser(t, "owner");
    const invite = (role: string) => withPlatform(PLATFORM_ACTOR, (q) =>
      q.query("insert into identity.invitations(tenant_id, email, role, token_hash, invited_by, expires_at) values ($1,$2,$3,$4,$5, now() + interval '1 day')",
        [t, `i-${randomUUID().slice(0, 6)}@example.test`, role, randomUUID(), owner]));
    for (const r of TENANT_ROLES) await expect(invite(r)).resolves.toBeTruthy();
    for (const r of ["specialist", "super_admin", "cmo", "sales"]) await expect(invite(r)).rejects.toThrow(/check constraint/);
  });

  it("still blocks anyone changing their own role, whatever the new role", async () => {
    const t = await makeTenant();
    const me = await makeUser(t, "co_admin_sales");
    await expect(withTenant({ tenantId: t, userId: me, role: "co_admin_sales" }, (q) =>
      q.query("update identity.users set role = 'owner' where id = $1", [me]))).rejects.toThrow(/own role/);
  });
});
