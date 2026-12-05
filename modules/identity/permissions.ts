import { ForbiddenError } from "./errors";
export { ForbiddenError } from "./errors";

/** Roles inside a business. The CMO role was replaced by the Marketing department (migration 0034). */
export const BUSINESS_ROLES = ["owner", "marketing_lead", "marketing_member", "sales"] as const;
export type BusinessRole = (typeof BUSINESS_ROLES)[number];
export type Role = "super_admin" | BusinessRole;
/** The Marketing department: leads approve what leaves marketing; members submit. */
export const MARKETING_ROLES = ["marketing_lead", "marketing_member"] as const;
export type MarketingRole = (typeof MARKETING_ROLES)[number];

export const isMarketing = (role: Role | string | null | undefined): role is MarketingRole => role === "marketing_lead" || role === "marketing_member";
export const isMarketingLead = (role: Role | string | null | undefined): boolean => role === "marketing_lead";

const LABELS: Record<Role, string> = { super_admin: "Platform staff", owner: "Owner", marketing_lead: "Marketing lead", marketing_member: "Marketing member", sales: "Sales" };
/** How screens name a role. */
export function roleLabel(role: Role | string): string {
  return LABELS[role as Role] ?? "Team member";
}
export type Actor = { userId: string; tenantId: string | null; role: Role };

const RULES = {
  "platform.console": ["super_admin"],
  "business.manage_all": ["super_admin"],
  "integrations.manage": ["super_admin"],
  "plans.manage": ["super_admin"],
  "audit.read_all": ["super_admin"],
  "privacy.manage": ["super_admin"],
  /** Research engines, usage and margin per business, plan limits, engine on/off and rollback. Never a business's experiment content. */
  "platform.research": ["super_admin"],
  "business.read_own": ["owner", "marketing_lead", "marketing_member", "sales"],
  "business.settings": ["owner"],
  "billing.manage": ["owner"],
  "team.manage": ["owner"],
  "audit.read_own": ["owner"],
  "integrations.connect": ["owner"],
  /** Connect the business's own Stripe account and set the products the team can invoice for. */
  "payments.manage": ["owner"],
  /** Send and void invoices to customers from the selling screens. Never marketing. */
  "payments.invoice": ["owner", "sales"],
  "sales.workspace": ["owner", "sales"],
  // Marketing department. Sales never sees research, campaigns or approvals.
  "research.workspace": ["owner", "marketing_lead", "marketing_member"],
  "marketing.workspace": ["owner", "marketing_lead", "marketing_member"],
  /** Send work that leaves marketing (ad copy, buyer profiles, campaign drafts, paid rounds) for approval. */
  "marketing.submit": ["marketing_lead", "marketing_member"],
  /** Approve, reject with a note, or edit and approve. Nobody decides their own submission (modules/marketing). */
  "marketing.approve": ["owner", "marketing_lead"],
  /** Edit and approve a research focus group before it runs (shared research layer). Never a marketing member. */
  "research.approve": ["owner", "marketing_lead"],
  "marketing.budget.read": ["owner", "marketing_lead", "marketing_member"],
  "marketing.budget.set": ["owner"],
  /** Aggregated sales outcomes only, never individual calls, emails, texts or recordings. */
  "marketing.insight": ["owner", "marketing_lead", "marketing_member"],
  /** Record a real-world signal on the Learning screen. */
  "learning.record_signal": ["owner", "marketing_lead"],
  /** Approved playbooks and buyer lists, shared with sales. */
  "playbooks.read": ["owner", "marketing_lead", "marketing_member", "sales"],
  // Results, desired outcomes and persona chat. A member can set a target and propose a round; only a lead runs it.
  "research.results.view": ["owner", "marketing_lead", "marketing_member"],
  "research.outcome.run": ["marketing_lead", "marketing_member"],
  "research.outcome.approve_round": ["marketing_lead"],
  "research.chat": ["marketing_lead", "marketing_member"],
  "research.ad_copy.approve": ["marketing_lead"],
  /** Revenue influenced by research, credits spent and return. */
  "research.owner_summary": ["owner"],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof RULES;
export const PERMISSIONS = Object.keys(RULES) as Permission[];

const PLATFORM_PERMS = new Set<Permission>(PERMISSIONS.filter((p) => p.startsWith("platform.") || p.endsWith("_all") || p === "integrations.manage" || p === "plans.manage" || p === "privacy.manage"));

/** Server-side permission check. Tenant permissions need a target in the actor's own business. */
export function can(actor: Actor, perm: Permission, target?: { tenantId?: string | null }): boolean {
  if (!(RULES[perm] as readonly Role[]).includes(actor.role)) return false;
  if (PLATFORM_PERMS.has(perm)) return actor.role === "super_admin";
  if (!actor.tenantId || !target?.tenantId) return false;
  return target.tenantId === actor.tenantId;
}

export function assertCan(actor: Actor, perm: Permission, target?: { tenantId?: string | null }): void {
  if (!can(actor, perm, target)) throw new ForbiddenError(perm);
}

type Assignable = Exclude<Role, never>;
export type AssignResult = { ok: true } | { ok: false; reason: string };

/**
 * Role rules from the brief: nobody changes their own role, only owners assign marketing and sales roles
 * (in their own business, several marketing leads allowed), only the super admin assigns owners, and a business keeps one owner.
 * `ownersLeft` is the number of owners the business has now.
 */
export function canAssignRole(
  actor: Actor,
  target: { userId: string; tenantId: string | null; currentRole: Role },
  newRole: Assignable,
  ownersLeft: number,
): AssignResult {
  if (target.userId === actor.userId) return { ok: false, reason: "You can't change your own role" };
  if (newRole === "super_admin" || target.currentRole === "super_admin") return { ok: false, reason: "Platform staff are created separately" };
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
