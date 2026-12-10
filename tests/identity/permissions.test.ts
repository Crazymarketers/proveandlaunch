import { describe, it, expect } from "vitest";
import { can, assertCan, canAssignRole, ForbiddenError, PERMISSIONS, MARKETING_ROLES, isMarketing, isMarketingLead, roleLabel, BUSINESS_ROLES, type Actor, type Permission } from "@/modules/identity/permissions";

const T1 = "11111111-1111-1111-1111-111111111111";
const T2 = "22222222-2222-2222-2222-222222222222";
const admin: Actor = { userId: "a", tenantId: null, role: "super_admin" };
const owner: Actor = { userId: "o", tenantId: T1, role: "owner" };
const lead: Actor = { userId: "l", tenantId: T1, role: "marketing_lead" };
const member: Actor = { userId: "mm", tenantId: T1, role: "marketing_member" };
const sales: Actor = { userId: "s", tenantId: T1, role: "sales" };

// Expected matrix, straight from docs/build-plan.md (Permissions).
const MATRIX: Record<Permission, Array<Actor["role"]>> = {
  "platform.console": ["super_admin"],
  "business.manage_all": ["super_admin"],
  "integrations.manage": ["super_admin"],
  "plans.manage": ["super_admin"],
  "audit.read_all": ["super_admin"],
  "privacy.manage": ["super_admin"],
  "business.read_own": ["owner", "marketing_lead", "marketing_member", "sales"],
  "business.settings": ["owner"],
  "billing.manage": ["owner"],
  "team.manage": ["owner"],
  "audit.read_own": ["owner"],
  "integrations.connect": ["owner"],
  "payments.manage": ["owner"],
  "payments.invoice": ["owner", "sales"],
  "hiring.manage": ["owner"],
  "hiring.review": ["owner"],
  "sales.workspace": ["owner", "sales"],
  "platform.research": ["super_admin"],
  "research.workspace": ["owner", "marketing_lead", "marketing_member"],
  "marketing.workspace": ["owner", "marketing_lead", "marketing_member"],
  "marketing.submit": ["marketing_lead", "marketing_member"],
  "marketing.approve": ["owner", "marketing_lead"],
  "marketing.budget.read": ["owner", "marketing_lead", "marketing_member"],
  "marketing.budget.set": ["owner"],
  "marketing.insight": ["owner", "marketing_lead", "marketing_member"],
  "learning.record_signal": ["owner", "marketing_lead"],
  "ads.launch": ["owner", "marketing_lead"],
  "ads.report": ["owner", "marketing_lead", "marketing_member"],
  "playbooks.read": ["owner", "marketing_lead", "marketing_member", "sales"],
  "research.approve": ["owner", "marketing_lead"],
  "research.results.view": ["owner", "marketing_lead", "marketing_member"],
  "research.outcome.run": ["marketing_lead", "marketing_member"],
  "research.outcome.approve_round": ["marketing_lead"],
  "research.chat": ["marketing_lead", "marketing_member"],
  "research.ad_copy.approve": ["marketing_lead"],
  "research.owner_summary": ["owner"],
  "run.workspace": ["owner"],
  "run.manage": ["owner"],
  "run.approve": ["owner"],
  "platform.agents": ["super_admin"],
  "texting.send": ["owner", "sales"],
  "texting.manage": ["owner"],
};

describe("permission matrix", () => {
  it("covers every permission", () => {
    expect([...PERMISSIONS].sort()).toEqual(Object.keys(MATRIX).sort());
  });
  for (const actor of [admin, owner, lead, member, sales]) {
    for (const [perm, roles] of Object.entries(MATRIX) as [Permission, Actor["role"][]][]) {
      const allowed = roles.includes(actor.role);
      it(`${actor.role} ${allowed ? "can" : "cannot"} ${perm}`, () => {
        expect(can(actor, perm, actor.tenantId ? { tenantId: actor.tenantId } : undefined)).toBe(allowed);
      });
    }
  }
});

describe("cross-tenant targets", () => {
  it("an owner can never act on another business", () => {
    expect(can(owner, "team.manage", { tenantId: T2 })).toBe(false);
    expect(can(sales, "sales.workspace", { tenantId: T2 })).toBe(false);
  });
  it("a tenant permission with no target tenant is refused", () => {
    expect(can(owner, "team.manage")).toBe(false);
  });
  it("assertCan throws ForbiddenError with the permission name", () => {
    expect(() => assertCan(sales, "platform.console")).toThrow(ForbiddenError);
    try {
      assertCan(sales, "platform.console");
    } catch (e) {
      expect((e as ForbiddenError).permission).toBe("platform.console");
    }
  });
});

describe("role assignment rules", () => {
  const person = (role: Actor["role"], tenantId: string | null = T1, userId = "m") => ({ userId, tenantId, currentRole: role });

  it("an owner can make someone in their business a marketing lead, marketing member or Sales", () => {
    expect(canAssignRole(owner, person("sales"), "marketing_lead", 1)).toEqual({ ok: true });
    expect(canAssignRole(owner, person("marketing_lead"), "marketing_member", 1)).toEqual({ ok: true });
    expect(canAssignRole(owner, person("marketing_member"), "sales", 1)).toEqual({ ok: true });
  });
  it("an owner can have several marketing leads", () => {
    expect(canAssignRole(owner, person("marketing_member", T1, "x1"), "marketing_lead", 1)).toEqual({ ok: true });
    expect(canAssignRole(owner, person("sales", T1, "x2"), "marketing_lead", 1)).toEqual({ ok: true });
  });
  it("an owner cannot make anyone an owner", () => {
    expect(canAssignRole(owner, person("sales"), "owner", 1)).toEqual({ ok: false, reason: "Only platform staff can assign owners" });
  });
  it("only the super admin assigns owners", () => {
    expect(canAssignRole(admin, person("sales"), "owner", 1)).toEqual({ ok: true });
  });
  it("nobody changes their own role", () => {
    expect(canAssignRole(owner, person("owner", T1, owner.userId), "sales", 2)).toEqual({ ok: false, reason: "You can't change your own role" });
    expect(canAssignRole(admin, person("super_admin", null, admin.userId), "owner", 0)).toEqual({ ok: false, reason: "You can't change your own role" });
  });
  it("a business always keeps one owner", () => {
    expect(canAssignRole(admin, person("owner"), "sales", 1)).toEqual({ ok: false, reason: "A business needs at least one owner" });
    expect(canAssignRole(admin, person("owner"), "sales", 2)).toEqual({ ok: true });
  });
  it("an owner cannot change roles in another business", () => {
    expect(canAssignRole(owner, person("sales", T2), "marketing_lead", 1)).toEqual({ ok: false, reason: "That person isn't in your business" });
  });
  it("marketing leads, marketing members and Sales cannot assign roles", () => {
    expect(canAssignRole(lead, person("marketing_member"), "marketing_lead", 1)).toEqual({ ok: false, reason: "Only owners can change roles" });
    expect(canAssignRole(member, person("sales"), "marketing_member", 1).ok).toBe(false);
    expect(canAssignRole(sales, person("sales"), "marketing_lead", 1).ok).toBe(false);
  });
  it("a marketing member cannot promote themselves to lead", () => {
    expect(canAssignRole(member, person("marketing_member", T1, member.userId), "marketing_lead", 1)).toEqual({ ok: false, reason: "You can't change your own role" });
  });
  it("nobody can be made a super admin through role assignment", () => {
    expect(canAssignRole(admin, person("owner"), "super_admin", 2)).toEqual({ ok: false, reason: "Platform staff are created separately" });
  });
});

describe("marketing role helpers", () => {
  it("lists the business roles and the two marketing roles; CMO no longer exists", () => {
    expect([...BUSINESS_ROLES]).toEqual(["owner", "marketing_lead", "marketing_member", "sales"]);
    expect([...MARKETING_ROLES]).toEqual(["marketing_lead", "marketing_member"]);
    expect((BUSINESS_ROLES as readonly string[]).includes("cmo")).toBe(false);
  });
  it("tells marketing roles apart", () => {
    expect(isMarketing("marketing_lead")).toBe(true);
    expect(isMarketing("marketing_member")).toBe(true);
    expect(isMarketing("owner")).toBe(false);
    expect(isMarketing("sales")).toBe(false);
    expect(isMarketingLead("marketing_lead")).toBe(true);
    expect(isMarketingLead("marketing_member")).toBe(false);
  });
  it("names every role the way screens show it", () => {
    expect(roleLabel("owner")).toBe("Owner");
    expect(roleLabel("marketing_lead")).toBe("Marketing lead");
    expect(roleLabel("marketing_member")).toBe("Marketing member");
    expect(roleLabel("sales")).toBe("Sales");
    expect(roleLabel("super_admin")).toBe("Platform staff");
  });
});
