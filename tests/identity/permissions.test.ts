import { describe, it, expect } from "vitest";
import {
  can, assertCan, canAssignRole, ForbiddenError, PERMISSIONS, ROLES, TENANT_ROLES, PLATFORM_ROLES, ROLE_LABEL, isPlatformRole,
  type Actor, type Permission, type Role,
} from "@/modules/identity/permissions";

const T1 = "11111111-1111-1111-1111-111111111111";
const T2 = "22222222-2222-2222-2222-222222222222";
const actor = (role: Role, userId = role): Actor => ({ userId, tenantId: isPlatformRole(role) ? null : T1, role });
const admin = actor("super_admin");
const owner = actor("owner");
const salesRep = actor("sales_rep");

// Expected matrix: docs/decisions/0001-extended-roles.md. Written out in full so a change to the rules is a deliberate test change.
const MATRIX: Record<Permission, Role[]> = {
  "platform.console": ["super_admin"],
  "business.manage_all": ["super_admin"],
  "integrations.manage": ["super_admin"],
  "plans.manage": ["super_admin"],
  "audit.read_all": ["super_admin"],
  "specialist.console": ["specialist"],
  "business.read_own": ["owner", "co_admin_research", "co_admin_marketing", "co_admin_sales", "research", "marketing", "sales_manager", "sales_rep", "front_desk"],
  "business.settings": ["owner"],
  "billing.manage": ["owner"],
  "team.manage": ["owner"],
  "team.read": ["owner", "co_admin_research", "co_admin_marketing", "co_admin_sales"],
  "audit.read_own": ["owner"],
  "sales.workspace": ["owner", "co_admin_sales", "sales_manager", "sales_rep"],
  "sales.team": ["owner", "co_admin_sales", "sales_manager"],
  "research.workspace": ["owner", "co_admin_research", "co_admin_marketing", "research"],
  "marketing.workspace": ["owner", "co_admin_marketing", "marketing"],
  "agents.manage": ["owner", "co_admin_research", "co_admin_marketing", "co_admin_sales"],
  "frontdesk.workspace": ["owner", "front_desk"],
};

describe("roles", () => {
  it("lists every role exactly once, split into platform and tenant roles", () => {
    expect([...PLATFORM_ROLES].sort()).toEqual(["specialist", "super_admin"]);
    expect(new Set(ROLES).size).toBe(ROLES.length);
    expect([...ROLES].sort()).toEqual([...PLATFORM_ROLES, ...TENANT_ROLES].sort());
    expect(TENANT_ROLES).not.toContain("cmo");
    expect(TENANT_ROLES).not.toContain("sales");
  });
  it("gives every role a label for the interface", () => {
    for (const r of ROLES) expect(ROLE_LABEL[r]).toMatch(/\S/);
    expect(ROLE_LABEL.co_admin_sales).toBe("Co-admin · Sales");
  });
});

describe("permission matrix", () => {
  it("covers every permission", () => {
    expect([...PERMISSIONS].sort()).toEqual(Object.keys(MATRIX).sort());
  });
  for (const role of ROLES) {
    const a = actor(role);
    for (const [perm, roles] of Object.entries(MATRIX) as [Permission, Role[]][]) {
      const allowed = roles.includes(role);
      it(`${role} ${allowed ? "can" : "cannot"} ${perm}`, () => {
        expect(can(a, perm, a.tenantId ? { tenantId: a.tenantId } : undefined)).toBe(allowed);
      });
    }
  }
});

describe("platform and tenant boundaries", () => {
  it("nobody in a business can use a platform permission, even with a forged role", () => {
    expect(can({ userId: "x", tenantId: T1, role: "super_admin" }, "platform.console")).toBe(false);
    expect(can({ userId: "x", tenantId: T1, role: "specialist" }, "specialist.console")).toBe(false);
  });
  it("platform staff get no tenant permissions", () => {
    for (const p of PLATFORM_ROLES) {
      expect(can(actor(p), "business.read_own", { tenantId: T1 })).toBe(false);
      expect(can(actor(p), "sales.workspace", { tenantId: T1 })).toBe(false);
    }
  });
  it("nobody can act on another business", () => {
    for (const r of TENANT_ROLES) {
      for (const perm of PERMISSIONS) expect(can(actor(r), perm, { tenantId: T2 })).toBe(false);
    }
  });
  it("a tenant permission with no target tenant is refused", () => {
    expect(can(owner, "team.manage")).toBe(false);
  });
  it("assertCan throws ForbiddenError with the permission name", () => {
    expect(() => assertCan(salesRep, "platform.console")).toThrow(ForbiddenError);
    try {
      assertCan(salesRep, "platform.console");
    } catch (e) {
      expect((e as ForbiddenError).permission).toBe("platform.console");
    }
  });
});

describe("role assignment rules", () => {
  const member = (role: Role, tenantId: string | null = T1, userId = "m") => ({ userId, tenantId, currentRole: role });
  const assignable = TENANT_ROLES.filter((r) => r !== "owner");

  it("an owner can give anyone in their business any role except owner", () => {
    for (const to of assignable) expect(canAssignRole(owner, member("sales_rep"), to, 1)).toEqual({ ok: true });
  });
  it("an owner cannot make anyone an owner", () => {
    expect(canAssignRole(owner, member("sales_rep"), "owner", 1)).toEqual({ ok: false, reason: "Only platform staff can assign owners" });
  });
  it("only the super admin assigns owners", () => {
    expect(canAssignRole(admin, member("sales_rep"), "owner", 1)).toEqual({ ok: true });
  });
  it("nobody changes their own role", () => {
    expect(canAssignRole(owner, member("owner", T1, owner.userId), "sales_rep", 2)).toEqual({ ok: false, reason: "You can't change your own role" });
    expect(canAssignRole(admin, member("super_admin", null, admin.userId), "owner", 0)).toEqual({ ok: false, reason: "You can't change your own role" });
    const head = actor("co_admin_sales");
    expect(canAssignRole(head, member("co_admin_sales", T1, head.userId), "sales_manager", 1)).toEqual({ ok: false, reason: "You can't change your own role" });
  });
  it("a business always keeps one owner", () => {
    expect(canAssignRole(admin, member("owner"), "sales_rep", 1)).toEqual({ ok: false, reason: "A business needs at least one owner" });
    expect(canAssignRole(admin, member("owner"), "sales_rep", 2)).toEqual({ ok: true });
  });
  it("an owner cannot change roles in another business", () => {
    expect(canAssignRole(owner, member("sales_rep", T2), "marketing", 1)).toEqual({ ok: false, reason: "That person isn't in your business" });
  });
  it("only owners and the super admin assign roles: co-admins, members and specialists cannot", () => {
    for (const r of [...TENANT_ROLES.filter((x) => x !== "owner"), "specialist"] as Role[]) {
      expect(canAssignRole(actor(r), member("sales_rep"), "marketing", 1)).toEqual({ ok: false, reason: "Only owners can change roles" });
    }
  });
  it("nobody can be made platform staff through role assignment, and platform staff can't be changed there", () => {
    for (const p of PLATFORM_ROLES) {
      expect(canAssignRole(admin, member("owner"), p, 2)).toEqual({ ok: false, reason: "Platform staff are created separately" });
      expect(canAssignRole(admin, member(p, null), "owner", 2)).toEqual({ ok: false, reason: "Platform staff are created separately" });
    }
  });
});
