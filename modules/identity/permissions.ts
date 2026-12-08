import { ForbiddenError } from "./errors";
export { ForbiddenError } from "./errors";

/**
 * Roles (docs/decisions/0001-extended-roles.md). Platform staff work outside any business; everyone else
 * belongs to exactly one. A co-admin heads one department, and the department is part of the role name,
 * so every rule below stays a plain lookup.
 */
export const PLATFORM_ROLES = ["super_admin", "specialist"] as const;
export const TENANT_ROLES = [
  "owner",
  "co_admin_research", "co_admin_marketing", "co_admin_sales",
  "research", "marketing",
  "sales_manager", "sales_rep",
  "front_desk",
] as const;
export const ROLES = [...PLATFORM_ROLES, ...TENANT_ROLES] as const;

export type PlatformRole = (typeof PLATFORM_ROLES)[number];
export type TenantRole = (typeof TENANT_ROLES)[number];
export type Role = PlatformRole | TenantRole;
export type Actor = { userId: string; tenantId: string | null; role: Role };

export const ROLE_LABEL: Record<Role, string> = {
  super_admin: "Super admin",
  specialist: "Specialist",
  owner: "Owner",
  co_admin_research: "Co-admin · Research",
  co_admin_marketing: "Co-admin · Marketing",
  co_admin_sales: "Co-admin · Sales",
  research: "Research",
  marketing: "Marketing",
  sales_manager: "Sales manager",
  sales_rep: "Sales rep",
  front_desk: "Front desk",
};

/** One line per role for the team pages: what this person can open. */
export const ROLE_SUMMARY: Record<Role, string> = {
  super_admin: "Runs the platform for every business.",
  specialist: "Looks after the agents of the businesses assigned to them.",
  owner: "Everything inside this business: team, billing, sales and settings.",
  co_admin_research: "Heads research: experiments and results, and the agents working for research. Not billing or settings.",
  co_admin_marketing: "Heads marketing: campaigns, lists, messages and research, and the agents working for marketing. Not billing or settings.",
  co_admin_sales: "Heads sales: every salesperson's leads, pipeline and meetings, and the agents working for sales. Not billing or settings.",
  research: "Research experiments and results. Not sales, billing, team or settings.",
  marketing: "Campaigns, lead lists and messages. Not sales, billing, team or settings.",
  sales_manager: "Every salesperson's leads, pipeline, meetings, calls, email and texts. Not billing, team or settings.",
  sales_rep: "Their own leads, pipeline, meetings, calls, email and texts. Not billing, team or settings.",
  front_desk: "Today's hand-offs and approvals from the business's agents. Nothing else.",
};

export const isPlatformRole = (r: string): r is PlatformRole => (PLATFORM_ROLES as readonly string[]).includes(r);
export const isTenantRole = (r: string): r is TenantRole => (TENANT_ROLES as readonly string[]).includes(r);

const CO_ADMINS = ["co_admin_research", "co_admin_marketing", "co_admin_sales"] as const;

const PLATFORM_RULES = {
  "platform.console": ["super_admin"],
  "business.manage_all": ["super_admin"],
  "integrations.manage": ["super_admin"],
  "plans.manage": ["super_admin"],
  "audit.read_all": ["super_admin"],
  "specialist.console": ["specialist"],
} as const satisfies Record<string, readonly PlatformRole[]>;

const TENANT_RULES = {
  "business.read_own": TENANT_ROLES,
  "business.settings": ["owner"],
  "billing.manage": ["owner"],
  "team.manage": ["owner"],
  "team.read": ["owner", ...CO_ADMINS],
  "audit.read_own": ["owner"],
  "sales.workspace": ["owner", "co_admin_sales", "sales_manager", "sales_rep"],
  // See and work every seller's leads, not just your own.
  "sales.team": ["owner", "co_admin_sales", "sales_manager"],
  // The marketing head keeps research access: it is what the CMO role had.
  "research.workspace": ["owner", "co_admin_research", "co_admin_marketing", "research"],
  "marketing.workspace": ["owner", "co_admin_marketing", "marketing"],
  "agents.manage": ["owner", ...CO_ADMINS],
  "frontdesk.workspace": ["owner", "front_desk"],
} as const satisfies Record<string, readonly TenantRole[]>;

const RULES: Record<string, readonly Role[]> = { ...PLATFORM_RULES, ...TENANT_RULES };

export type Permission = keyof typeof PLATFORM_RULES | keyof typeof TENANT_RULES;
export const PERMISSIONS = Object.keys(RULES) as Permission[];
const PLATFORM_PERMS = new Set<string>(Object.keys(PLATFORM_RULES));

/**
 * Server-side permission check. Platform permissions need platform staff (no business). Tenant permissions
 * need a target in the actor's own business.
 */
export function can(actor: Actor, perm: Permission, target?: { tenantId?: string | null }): boolean {
  if (!RULES[perm].includes(actor.role)) return false;
  if (PLATFORM_PERMS.has(perm)) return actor.tenantId === null && isPlatformRole(actor.role);
  if (!isTenantRole(actor.role) || !actor.tenantId || !target?.tenantId) return false;
  return target.tenantId === actor.tenantId;
}

export function assertCan(actor: Actor, perm: Permission, target?: { tenantId?: string | null }): void {
  if (!can(actor, perm, target)) throw new ForbiddenError(perm);
}

/** People who can own and work leads. */
export const SELLER_ROLES: readonly TenantRole[] = TENANT_RULES["sales.workspace"];
export const isSeller = (r: string): boolean => (SELLER_ROLES as readonly string[]).includes(r);

export type AssignResult = { ok: true } | { ok: false; reason: string };

/**
 * Role rules: nobody changes their own role; only owners assign roles in their business (any role but owner);
 * only the super admin assigns owners; platform staff are never made or changed here; a business keeps one owner.
 * `ownersLeft` is the number of owners the business has now.
 */
export function canAssignRole(
  actor: Actor,
  target: { userId: string; tenantId: string | null; currentRole: Role },
  newRole: Role,
  ownersLeft: number,
): AssignResult {
  if (target.userId === actor.userId) return { ok: false, reason: "You can't change your own role" };
  if (isPlatformRole(newRole) || isPlatformRole(target.currentRole)) return { ok: false, reason: "Platform staff are created separately" };
  if (actor.role === "owner") {
    if (target.tenantId !== actor.tenantId) return { ok: false, reason: "That person isn't in your business" };
    if (newRole === "owner" || target.currentRole === "owner") return { ok: false, reason: "Only platform staff can assign owners" };
  } else if (actor.role !== "super_admin") {
    return { ok: false, reason: "Only owners can change roles" };
  }
  if (target.currentRole === "owner" && newRole !== "owner" && ownersLeft <= 1) {
    return { ok: false, reason: "A business needs at least one owner" };
  }
  return { ok: true };
}
