/**
 * Roles and permissions. `can()`/`assertCan()` are the only server-side permission checks; screens never decide
 * access. Also the role-assignment rules: nobody changes their own role, owners assign every business role except
 * owner, only the super admin assigns owners. The database mirrors the department split (migration 0072).
 */

import { ForbiddenError } from "./errors";
import { entitled, type Product, type Products } from "./entitlements";
import { PERMISSION_SERVICES, SERVICES, SERVICE_INFO, serviceAllowed, type Service, type Services } from "./services";
import { PART_KEYS, partAllows, partInfo, partOn, type PartKey, type PartsOff } from "./parts";
export { ForbiddenError } from "./errors";
// The request guard checks pages with it, next to can(); it reaches the identity module through this file.
export { partPathAllowed } from "./parts";

/**
 * Roles inside a business. The CMO role was replaced by the Marketing department (migration 0034); the sales and research
 * heads, sales managers, research and front desk came with extended roles (migration 0072, docs/decisions/0001).
 * `marketing_lead` is the marketing co-admin and `sales` is a sales rep.
 */
export const BUSINESS_ROLES = ["owner", "co_admin_sales", "co_admin_research", "marketing_lead", "marketing_member", "research", "sales_manager", "sales", "front_desk"] as const;
/** A role inside a business. */
export type BusinessRole = (typeof BUSINESS_ROLES)[number];
/** Any role: platform staff or a business role. */
export type Role = "super_admin" | BusinessRole;
/** The Marketing department: leads approve what leaves marketing; members submit. */
export const MARKETING_ROLES = ["marketing_lead", "marketing_member"] as const;
/** A Marketing department role. */
export type MarketingRole = (typeof MARKETING_ROLES)[number];

/** Whether the role is in the Marketing department. */
export const isMarketing = (role: Role | string | null | undefined): role is MarketingRole => role === "marketing_lead" || role === "marketing_member";
/** Whether the role is a Marketing lead (who approves). */
export const isMarketingLead = (role: Role | string | null | undefined): boolean => role === "marketing_lead";
/** People who sell (other than the owner): reps, sales managers and the sales co-admin. */
export const SELLER_ROLES = ["co_admin_sales", "sales_manager", "sales"] as const;
/** Whether the role sells (not counting the owner). */
export const isSeller = (role: Role | string | null | undefined): boolean => (SELLER_ROLES as readonly string[]).includes(role ?? "");
/** Whether the person can hold leads: the owner or anyone who sells. */
export const sellsHere = (role: Role | string | null | undefined): boolean => role === "owner" || isSeller(role);
/** The research department (its head and members). Lands in the marketing app, where research lives. */
export const RESEARCH_ROLES = ["co_admin_research", "research"] as const;
/** Whether the role is in the research department. */
export const isResearch = (role: Role | string | null | undefined): boolean => (RESEARCH_ROLES as readonly string[]).includes(role ?? "");
/** Every business role an owner can give, in the order pickers show them. Owners are made by ProveAndLaunch. */
export const ASSIGNABLE_ROLES = ["sales", "sales_manager", "co_admin_sales", "marketing_member", "marketing_lead", "research", "co_admin_research", "front_desk"] as const;
/** A role an owner can give. */
export type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

const LABELS: Record<Role, string> = {
  super_admin: "Platform staff", owner: "Owner", co_admin_sales: "Co-admin · Sales", co_admin_research: "Co-admin · Research",
  marketing_lead: "Marketing lead", marketing_member: "Marketing member", research: "Research", sales_manager: "Sales manager",
  sales: "Sales", front_desk: "Front desk",
};
/** One line on what each business role sees, for the team pickers. */
export const ROLE_SUMMARY: Record<BusinessRole, string> = {
  owner: "Everything inside this business: team, billing, research, sales and settings.",
  co_admin_sales: "Heads sales: every seller’s leads, calls and meetings, plus invoices. Not research, billing or settings.",
  sales_manager: "Every seller’s leads, calls and meetings, plus invoices. Not research, billing, team or settings.",
  sales: "Their own leads, pipeline, meetings, calls, email and texts. Not research, billing, team or settings.",
  marketing_lead: "Research, experiments, campaigns and approvals. Approves what leaves marketing. Sales results as totals only.",
  marketing_member: "Research, experiments and campaigns. Sends work to a lead for approval. Sales results as totals only.",
  co_admin_research: "Heads research: experiments, personas and results, and approves research rounds. Sales results as totals only.",
  research: "Research, experiments and personas. A research head or marketing lead approves rounds. Sales results as totals only.",
  front_desk: "The front desk for your agents’ hand-offs, when that opens. Until then, sign-in only: no sales or research data.",
};

/** How screens name a role. */
export function roleLabel(role: Role | string): string {
  return LABELS[role as Role] ?? "Team member";
}
/**
 * Who is acting: the user, their business (null for platform staff) and role, plus the business's product switches.
 * An actor built from a session always carries `products` (shared/security/guard.ts), so a product that is off refuses
 * its permissions. Only trusted internal callers (scheduled work, event consumers, tests) build actors without it.
 */
export type Actor = {
  userId: string; tenantId: string | null; role: Role; products?: Products;
  /**
   * Every role this person holds, main one first (./jobs). `role` is the one this request acts in, chosen by the request
   * guard; `can()` and the database look only at that one. Missing means just `role`.
   */
  jobs?: readonly Role[];
  /**
   * The services the owner gave this person (./services). Null or missing means no limit, which is what owners, platform
   * staff, people the owner never limited and trusted internal callers carry.
   */
  services?: Services;
  /**
   * Parts switched off for this person by the super admin, a reseller or their owner (./parts), releases included. A
   * session always carries it; missing means none, for trusted internal callers and tests.
   */
  partsOff?: PartsOff;
  /** Parts not released yet, for the greyed "Soon" entries in an owner's menu. Never decides access. */
  partsSoon?: PartsOff;
  /**
   * Platform staff only: the console permissions their staff role gives them (migration 0098). Null or missing means a
   * full admin, which is every staff account without a role, plus trusted internal callers and tests.
   */
  staffPerms?: readonly string[] | null;
  /** Platform staff only: 1 does the work, 2 may also be the second person on a console credit. Null = full admin. */
  staffLevel?: 1 | 2 | null;
};

const RULES = {
  "platform.console": ["super_admin"],
  "business.manage_all": ["super_admin"],
  "integrations.manage": ["super_admin"],
  "plans.manage": ["super_admin"],
  "audit.read_all": ["super_admin"],
  "privacy.manage": ["super_admin"],
  /** Research engines, usage and margin per business, plan limits, engine on/off and rollback. Never a business's experiment content. */
  "platform.research": ["super_admin"],
  "business.read_own": ["owner", "co_admin_sales", "co_admin_research", "marketing_lead", "marketing_member", "research", "sales_manager", "sales", "front_desk"],
  "business.settings": ["owner"],
  "billing.manage": ["owner"],
  "team.manage": ["owner"],
  "audit.read_own": ["owner"],
  "integrations.connect": ["owner"],
  /** Connect the business's own Stripe account and set the products the team can invoice for. */
  "payments.manage": ["owner"],
  /** Send and void invoices to customers from the selling screens. Never marketing. */
  "payments.invoice": ["owner", "co_admin_sales", "sales_manager", "sales"],
  /** Hiring pack (products/run/hiring): role templates, approving their rules, candidates and credential checks. Owners only for now. */
  "hiring.manage": ["owner"],
  /** Advance or reject a candidate. A rejection always needs a person and a reason. Owners only until the recruiter role. */
  "hiring.review": ["owner"],
  "sales.workspace": ["owner", "co_admin_sales", "sales_manager", "sales"],
  /** Place a phone call from the dialer. Everyone who sells; the owner can switch it off per person (Calls service). */
  "calls.make": ["owner", "co_admin_sales", "sales_manager", "sales"],
  /** Every seller's leads, calls, meetings and mailboxes. A rep sees only their own (the database agrees, migration 0072). */
  "sales.team": ["owner", "co_admin_sales", "sales_manager"],
  // Marketing and research departments. Sales never sees research, campaigns or approvals.
  "research.workspace": ["owner", "co_admin_research", "marketing_lead", "marketing_member", "research"],
  "marketing.workspace": ["owner", "marketing_lead", "marketing_member"],
  /** Send work that leaves marketing (ad copy, buyer profiles, campaign drafts, paid rounds) for approval. */
  "marketing.submit": ["marketing_lead", "marketing_member"],
  /** Approve, reject with a note, or edit and approve. Nobody decides their own submission (products/launch/marketing). */
  "marketing.approve": ["owner", "marketing_lead"],
  /** Edit and approve a research focus group before it runs (shared research layer). Never a marketing member. */
  "research.approve": ["owner", "co_admin_research", "marketing_lead"],
  "marketing.budget.read": ["owner", "marketing_lead", "marketing_member"],
  "marketing.budget.set": ["owner"],
  /** Aggregated sales outcomes only, never individual calls, emails, texts or recordings. */
  "marketing.insight": ["owner", "co_admin_research", "marketing_lead", "marketing_member", "research"],
  /** Record a real-world signal on the Learning screen. */
  "learning.record_signal": ["owner", "marketing_lead"],
  /** Record that an approved ad went live (and stop it). Launching spends the business's money, so leads and the owner only. */
  "ads.launch": ["owner", "marketing_lead"],
  /** Report a live ad's real results (typed in or pasted from the ad platform's export). */
  "ads.report": ["owner", "marketing_lead", "marketing_member"],
  /** Approved playbooks and buyer lists, shared with sales. */
  "playbooks.read": ["owner", "co_admin_sales", "marketing_lead", "marketing_member", "sales_manager", "sales"],
  // Results, desired outcomes and persona chat. A member can set a target and propose a round; only a lead runs it.
  "research.results.view": ["owner", "co_admin_research", "marketing_lead", "marketing_member", "research"],
  "research.outcome.run": ["co_admin_research", "marketing_lead", "marketing_member", "research"],
  "research.outcome.approve_round": ["co_admin_research", "marketing_lead"],
  "research.chat": ["co_admin_research", "marketing_lead", "marketing_member", "research"],
  /** Rerun a finished experiment with an improvement. A member asks; the owner or a lead starts it (and approves a member's ask). */
  "research.rerun.ask": ["owner", "co_admin_research", "marketing_lead", "marketing_member", "research"],
  "research.rerun.start": ["owner", "co_admin_research", "marketing_lead"],
  "research.ad_copy.approve": ["marketing_lead"],
  /** Revenue influenced by research, credits spent and return. */
  "research.owner_summary": ["owner"],
  /** Run (agents): Today, Results, Agents, Approvals and Specialist. Owners only until the company-user role (Stage 4). */
  "run.workspace": ["owner"],
  /** Hire agents and set their autonomy, limits, unattended sending and pause (products/run/agents). Owners only for now. */
  "run.manage": ["owner"],
  /** Decide what agents hand to a person: approve, edit and approve, decline, or resolve. */
  "run.approve": ["owner"],
  /** Agent first names per industry and which outside providers have a signed BAA (products/run/agents). */
  "platform.agents": ["super_admin"],
  /** Run our own voice network: trunks to telcos and carriers, rate decks, routes, sell prices, numbers and each business's limits (products/voice/voice). */
  "platform.voice.manage": ["super_admin"],
  /** Text a person from the business's registered number (SMS add-on). Sales still owns the lead (sales.workspace). */
  "texting.send": ["owner", "sales"],
  /** Fill in the carrier registration (A2P 10DLC) texting needs (SMS add-on). */
  "texting.manage": ["owner"],
  /** Run the SMS gateway (sms/design/admin-controls.md): partners, routes, prices, rules, SMPP logins, refunds, pauses. */
  "platform.sms.manage": ["super_admin"],
  /**
   * Make platform staff roles and give them to staff accounts (migration 0098). Never on a staff role, so only full
   * admins (staff with no role) have it.
   */
  "platform.staff.manage": ["super_admin"],
  /**
   * Act on security alerts (close, sign someone out), incident notices to businesses and the problem list (finding
   * S-277). Reading those pages stays on platform.console, so every staff member can still reach their own two-step.
   */
  "platform.security": ["super_admin"],
  /**
   * Send SMS through the gateway (estimate, send, schedule, stop a campaign) and pull delivery reports. Every
   * department has its own SMS space (owner, 20 Dec 2026). Staff send only within the allowance the owner gives them
   * (sms.allocate), and see only their own campaigns, or their department's if they lead it (migration 0091).
   */
  "sms.send": ["owner", "co_admin_sales", "co_admin_research", "marketing_lead", "marketing_member", "research", "sales_manager", "sales", "front_desk"],
  /** Give each staff member an SMS allowance (monthly, one-off or no limit). Owner only, never for themselves. */
  "sms.allocate": ["owner"],
  /** The business's SMS set-up: API keys, sender name requests, webhook. Never a member (keys can spend credits). */
  "sms.manage": ["owner", "marketing_lead"],
} as const satisfies Record<string, readonly Role[]>;

/** The name of a permission, like `team.manage`. */
export type Permission = keyof typeof RULES;
/** Every permission name. */
export const PERMISSIONS = Object.keys(RULES) as Permission[];

const PLATFORM_PERMS = new Set<Permission>(PERMISSIONS.filter((p) => p.startsWith("platform.") || p.endsWith("_all") || p === "integrations.manage" || p === "plans.manage" || p === "privacy.manage"));

/**
 * Server-side permission check. Tenant permissions need a target in the actor's own business, the business must have
 * the product the permission belongs to switched on (./entitlements), the owner must not have switched the
 * permission's service off for this person (./services), and nobody above may have switched its part off (./parts).
 */
export function can(actor: Actor, perm: Permission, target?: { tenantId?: string | null }): boolean {
  if (!(RULES[perm] as readonly Role[]).includes(actor.role)) return false;
  // A staff role limits a staff account to the permissions on it (migration 0098); no role means a full admin.
  if (PLATFORM_PERMS.has(perm)) return actor.role === "super_admin" && (actor.staffPerms == null || actor.staffPerms.includes(perm));
  if (!actor.tenantId || !target?.tenantId) return false;
  if (target.tenantId !== actor.tenantId) return false;
  return entitled(actor.products, perm) && serviceAllowed(actor.services, perm) && partAllows(actor.partsOff, perm);
}

/**
 * The console permissions a staff role can hold, in the order the console lists them. Same list as the check on
 * identity.staff_roles.perms (migration 0098); platform.staff.manage is never on it, so only full admins manage roles.
 */
export const STAFF_ROLE_PERMS = ["platform.console", "business.manage_all", "integrations.manage", "plans.manage", "audit.read_all", "privacy.manage",
  "platform.research", "platform.agents", "platform.sms.manage", "platform.security"] as const satisfies readonly Permission[];
/** A permission a staff role can hold. */
export type StaffRolePerm = (typeof STAFF_ROLE_PERMS)[number];

/** Whether the staff member may be the second person on a console credit: a full admin or a level 2 role. */
export const mayCheck = (actor: Actor): boolean => actor.role === "super_admin" && actor.staffLevel !== 1;

/** Whether the role alone allows the permission, before the business's products, the person's services or the target. */
export function roleAllows(role: Role, perm: Permission): boolean {
  return (RULES[perm] as readonly Role[]).includes(role);
}

/**
 * The services an owner can switch for someone in this role, in a business with these products: a service shows only
 * when the business has its product and the role can use at least one permission that belongs to that service alone. Services the role can't use
 * are left out of the picker rather than shown as switches that would do nothing.
 */
export function servicesForRole(role: Role, products: Products): Service[] {
  return SERVICES.filter((s) => products[SERVICE_INFO[s].product as Product] === true
    // Shared permissions (playbooks, sales totals) don't count: a rep reading playbooks isn't doing research.
    && PERMISSIONS.some((p) => PERMISSION_SERVICES[p]?.length === 1 && PERMISSION_SERVICES[p]![0] === s && roleAllows(role, p)));
}

/**
 * The parts an owner can switch for someone in this role (or these jobs): inside a service the business has, usable by the role, and not
 * already off for the owner's own business. What the role can't open is left out, so no switch does nothing.
 */
export function partsForRole(roles: Role | readonly Role[], products: Products, ownersOff: PartsOff): PartKey[] {
  return PART_KEYS.filter((k) => {
    const { person, built } = partInfo(k);
    return built && !!person && products[SERVICE_INFO[person.service].product as Product] === true && [roles].flat().some((r) => roleAllows(r, person.perm)) && partOn(ownersOff, k);
  });
}

/**
 * True when the role allows the permission but the business doesn't have the product: pages answer 403 for this
 * instead of the "your role can't" restricted state, since no one in the business can open it.
 */
export function notEntitled(actor: Actor, perm: Permission): boolean {
  return (RULES[perm] as readonly Role[]).includes(actor.role) && !!actor.tenantId && !entitled(actor.products, perm);
}

/** Throws ForbiddenError unless the actor has the permission (for the target business, when given). */
export function assertCan(actor: Actor, perm: Permission, target?: { tenantId?: string | null }): void {
  if (!can(actor, perm, target)) throw new ForbiddenError(perm);
}

type Assignable = Exclude<Role, never>;
/** Whether a role change is allowed, and why not. */
export type AssignResult = { ok: true } | { ok: false; reason: string };

/**
 * Role rules from the brief: nobody changes their own role, only owners assign business roles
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
