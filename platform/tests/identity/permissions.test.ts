import { describe, it, expect } from "vitest";
import { can, assertCan, canAssignRole, ForbiddenError, PERMISSIONS, MARKETING_ROLES, isMarketing, isMarketingLead, roleLabel, BUSINESS_ROLES, ASSIGNABLE_ROLES, ROLE_SUMMARY, isSeller, sellsHere, isResearch, type Actor, type Permission } from "@/platform/identity/permissions";

const T1 = "11111111-1111-1111-1111-111111111111";
const T2 = "22222222-2222-2222-2222-222222222222";
const admin: Actor = { userId: "a", tenantId: null, role: "super_admin" };
const owner: Actor = { userId: "o", tenantId: T1, role: "owner" };
const lead: Actor = { userId: "l", tenantId: T1, role: "marketing_lead" };
const member: Actor = { userId: "mm", tenantId: T1, role: "marketing_member" };
const sales: Actor = { userId: "s", tenantId: T1, role: "sales" };
const salesHead: Actor = { userId: "cs", tenantId: T1, role: "co_admin_sales" };
const researchHead: Actor = { userId: "cr", tenantId: T1, role: "co_admin_research" };
const researcher: Actor = { userId: "r", tenantId: T1, role: "research" };
const manager: Actor = { userId: "sm", tenantId: T1, role: "sales_manager" };
const frontDesk: Actor = { userId: "fd", tenantId: T1, role: "front_desk" };

// Expected matrix, from docs/build-plan.md (Permissions) and docs/decisions/0001-extended-roles.md.
const MATRIX: Record<Permission, Array<Actor["role"]>> = {
  "platform.console": ["super_admin"],
  "business.manage_all": ["super_admin"],
  "integrations.manage": ["super_admin"],
  "plans.manage": ["super_admin"],
  "audit.read_all": ["super_admin"],
  "privacy.manage": ["super_admin"],
  "business.read_own": ["owner", "co_admin_sales", "co_admin_research", "marketing_lead", "marketing_member", "research", "sales_manager", "sales", "front_desk"],
  "business.settings": ["owner"],
  "billing.manage": ["owner"],
  "team.manage": ["owner"],
  "audit.read_own": ["owner"],
  "integrations.connect": ["owner"],
  "payments.manage": ["owner"],
  "payments.invoice": ["owner", "co_admin_sales", "sales_manager", "sales"],
  "hiring.manage": ["owner"],
  "hiring.review": ["owner"],
  "sales.workspace": ["owner", "co_admin_sales", "sales_manager", "sales"],
  "calls.make": ["owner", "co_admin_sales", "sales_manager", "sales"],
  "sales.team": ["owner", "co_admin_sales", "sales_manager"],
  "platform.research": ["super_admin"],
  "research.workspace": ["owner", "co_admin_research", "marketing_lead", "marketing_member", "research"],
  "marketing.workspace": ["owner", "marketing_lead", "marketing_member"],
  "marketing.submit": ["marketing_lead", "marketing_member"],
  "marketing.approve": ["owner", "marketing_lead"],
  "marketing.budget.read": ["owner", "marketing_lead", "marketing_member"],
  "marketing.budget.set": ["owner"],
  "marketing.insight": ["owner", "co_admin_research", "marketing_lead", "marketing_member", "research"],
  "learning.record_signal": ["owner", "marketing_lead"],
  "ads.launch": ["owner", "marketing_lead"],
  "ads.report": ["owner", "marketing_lead", "marketing_member"],
  "playbooks.read": ["owner", "co_admin_sales", "marketing_lead", "marketing_member", "sales_manager", "sales"],
  "research.approve": ["owner", "co_admin_research", "marketing_lead"],
  "research.results.view": ["owner", "co_admin_research", "marketing_lead", "marketing_member", "research"],
  "research.outcome.run": ["co_admin_research", "marketing_lead", "marketing_member", "research"],
  "research.outcome.approve_round": ["co_admin_research", "marketing_lead"],
  "research.chat": ["co_admin_research", "marketing_lead", "marketing_member", "research"],
  "research.rerun.ask": ["owner", "co_admin_research", "marketing_lead", "marketing_member", "research"],
  "research.rerun.start": ["owner", "co_admin_research", "marketing_lead"],
  "research.ad_copy.approve": ["marketing_lead"],
  "research.owner_summary": ["owner"],
  "run.workspace": ["owner"],
  "run.manage": ["owner"],
  "run.approve": ["owner"],
  "platform.agents": ["super_admin"],
  "platform.voice.manage": ["super_admin"],
  "texting.send": ["owner", "sales"],
  "texting.manage": ["owner"],
  "platform.sms.manage": ["super_admin"],
  "platform.staff.manage": ["super_admin"],
  "platform.security": ["super_admin"],
  // Every department sends SMS within the owner's allowance (owner, 20 Dec 2026).
  "sms.send": ["owner", "co_admin_sales", "co_admin_research", "marketing_lead", "marketing_member", "research", "sales_manager", "sales", "front_desk"],
  "sms.allocate": ["owner"],
  "sms.manage": ["owner", "marketing_lead"],
};

describe("permission matrix", () => {
  it("covers every permission", () => {
    expect([...PERMISSIONS].sort()).toEqual(Object.keys(MATRIX).sort());
  });
  for (const actor of [admin, owner, lead, member, sales, salesHead, researchHead, researcher, manager, frontDesk]) {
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
  it("an owner can give every new business role, and take it back", () => {
    for (const r of ["co_admin_sales", "co_admin_research", "research", "sales_manager", "front_desk"] as const) {
      expect(canAssignRole(owner, person("sales"), r, 1)).toEqual({ ok: true });
      expect(canAssignRole(owner, person(r), "sales", 1)).toEqual({ ok: true });
    }
  });
  it("co-admins and sales managers cannot assign roles, not even within their department", () => {
    expect(canAssignRole(salesHead, person("sales"), "sales_manager", 1)).toEqual({ ok: false, reason: "Only owners can change roles" });
    expect(canAssignRole(manager, person("sales"), "sales_manager", 1).ok).toBe(false);
    expect(canAssignRole(researchHead, person("research"), "co_admin_research", 1).ok).toBe(false);
  });
  it("a sales manager cannot promote themselves to sales co-admin", () => {
    expect(canAssignRole(manager, person("sales_manager", T1, manager.userId), "co_admin_sales", 1)).toEqual({ ok: false, reason: "You can't change your own role" });
  });
  it("nobody can be made a super admin through role assignment", () => {
    expect(canAssignRole(admin, person("owner"), "super_admin", 2)).toEqual({ ok: false, reason: "Platform staff are created separately" });
  });
});

describe("marketing role helpers", () => {
  it("lists the business roles and the two marketing roles; CMO no longer exists", () => {
    expect([...BUSINESS_ROLES]).toEqual(["owner", "co_admin_sales", "co_admin_research", "marketing_lead", "marketing_member", "research", "sales_manager", "sales", "front_desk"]);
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
    expect(roleLabel("co_admin_sales")).toBe("Co-admin · Sales");
    expect(roleLabel("co_admin_research")).toBe("Co-admin · Research");
    expect(roleLabel("sales_manager")).toBe("Sales manager");
    expect(roleLabel("research")).toBe("Research");
    expect(roleLabel("front_desk")).toBe("Front desk");
  });
});

describe("extended role helpers", () => {
  it("an owner can give every business role except owner, and every one has a summary", () => {
    expect([...ASSIGNABLE_ROLES].sort()).toEqual(BUSINESS_ROLES.filter((r) => r !== "owner").sort());
    for (const r of BUSINESS_ROLES) expect(ROLE_SUMMARY[r].length).toBeGreaterThan(20);
  });
  it("tells sellers apart from everyone else", () => {
    for (const r of ["sales", "sales_manager", "co_admin_sales"]) expect(isSeller(r)).toBe(true);
    for (const r of ["owner", "research", "front_desk", "marketing_lead"]) expect(isSeller(r)).toBe(false);
    expect(sellsHere("owner")).toBe(true);
    expect(sellsHere("front_desk")).toBe(false);
  });
  it("research roles are not marketing roles", () => {
    expect(isResearch("research")).toBe(true);
    expect(isResearch("co_admin_research")).toBe(true);
    expect(isMarketing("research")).toBe(false);
  });
  it("front desk can open nothing but its own business's basics and SMS (every department sends, owner 20 Dec 2026)", () => {
    expect(PERMISSIONS.filter((p) => can(frontDesk, p, { tenantId: T1 }))).toEqual(["business.read_own", "sms.send"]);
  });
});
