/**
 * Services: what one person in a business may use, chosen by the owner (asked for 2026-12-20: "everything should be
 * determined by the admin, so when a user logs in he sees what the admin has given them").
 *
 * Three layers decide access, and each can only take away:
 * 1. The business's products (./entitlements, set by the platform): Prove, Launch, Run and the SMS add-on.
 * 2. The person's role (./permissions): which department they work in and whose data they see. The database mirrors it.
 * 3. The person's services (this file, set by the owner on Team → person): sales, calls, texting, research, marketing and
 *    AI agents, switched on or off one by one.
 *
 * Within one job a service only takes away. Since 22 Dec 2026 an owner can also switch on a department someone's main role
 * isn't in: that gives them that department's role beside their own (./jobs, decision 0007), and the same checks then run
 * for whichever of their jobs a request belongs to. AI agents stay with owners. Services are finer than products (research and marketing are both
 * Prove, sales and calls are both Launch), which is why they are a separate list rather than a per-person copy of the
 * product switches.
 *
 * A person's list lives on identity.users.services (migration 0090). Null means "everything their jobs and the business
 * allow", so everyone who existed before this change keeps what they had. Owners are never limited (the database refuses
 * a list on an owner, and the session ignores one). Every check is on the server: `can()` in ./permissions refuses a
 * permission whose services are all off, and the request guard refuses a section of the app the person wasn't given.
 */

import type { Permission } from "./permissions";
import type { Product } from "./entitlements";

/** Every service an owner can switch for a person, in the order screens list them. */
export const SERVICES = ["sales", "voice", "sms", "research", "marketing", "agents"] as const;
/** One service. */
export type Service = (typeof SERVICES)[number];
/**
 * A person's services. null (or undefined, for trusted internal callers that build actors by hand) means no limit: the
 * role and the business's products decide alone.
 */
export type Services = readonly Service[] | null | undefined;

/** How screens name each service, the one line under it, and the product the business needs for it to exist at all. */
export const SERVICE_INFO: Record<Service, { label: string; blurb: string; product: Product }> = {
  sales: { label: "Sales", blurb: "Leads, pipeline, email, meetings and invoices", product: "launch" },
  voice: { label: "Calls", blurb: "Phone calls from the dialer", product: "launch" },
  sms: { label: "Texting", blurb: "Texts to leads and customers, and the SMS area", product: "sms" },
  research: { label: "Research", blurb: "Experiments, personas and results", product: "prove" },
  marketing: { label: "Marketing", blurb: "Campaigns, ads, budget and approvals", product: "prove" },
  agents: { label: "AI agents", blurb: "Today, results, agents and approvals", product: "run" },
};

/**
 * Calls are made from the sales app, so they need Sales too: a person with Calls but not Sales has nowhere to place a
 * call. Screens use this to explain the switch; the server needs no extra rule, since the sales app itself is refused
 * without Sales. Texting doesn't need Sales: every department sends from its own SMS area (/sms, migration 0091).
 */
export const SERVICE_NEEDS: Partial<Record<Service, Service>> = { voice: "sales" };

/**
 * Which services a permission belongs to: any one of them is enough. null means it belongs to no service (account, team,
 * billing and settings work for everyone the role allows). Typed over every permission, so a new permission can't be
 * added without saying which service it belongs to.
 */
export const PERMISSION_SERVICES: Record<Permission, readonly Service[] | null> = {
  "platform.console": null, "business.manage_all": null, "integrations.manage": null, "plans.manage": null, "audit.read_all": null,
  "privacy.manage": null, "platform.research": null, "platform.agents": null,
  "business.read_own": null, "business.settings": null, "billing.manage": null, "team.manage": null, "audit.read_own": null,
  "integrations.connect": null, "payments.manage": null,
  // Sales: the sales app, the team's sales work and invoices sent from the selling screens.
  "sales.workspace": ["sales"], "sales.team": ["sales"], "payments.invoice": ["sales"],
  // Calls: placing a call. Past calls stay in the sales history the person already sees.
  "calls.make": ["voice"],
  // Texting: sending texts and the carrier registration texting needs.
  "texting.send": ["sms"], "texting.manage": ["sms"],
  // The SMS area (/sms): sending and managing keys. Allocating allowances is owner-only, and owners are never limited.
  "sms.send": ["sms"], "sms.manage": ["sms"], "sms.allocate": null,
  // The SMS gateway console is the super admin's.
  "platform.sms.manage": null, "platform.staff.manage": null, "platform.security": null, "platform.voice.manage": null,
  // Research: experiments, personas, results, rounds and reruns.
  "research.workspace": ["research"], "research.approve": ["research"], "research.results.view": ["research"],
  "research.outcome.run": ["research"], "research.outcome.approve_round": ["research"], "research.chat": ["research"],
  "research.rerun.ask": ["research"], "research.rerun.start": ["research"], "research.owner_summary": ["research"],
  // Marketing: campaigns, approvals, budget and ads.
  "marketing.workspace": ["marketing"], "marketing.submit": ["marketing"], "marketing.approve": ["marketing"],
  "marketing.budget.read": ["marketing"], "marketing.budget.set": ["marketing"], "ads.launch": ["marketing"], "ads.report": ["marketing"],
  // Ad copy comes out of research and leaves through marketing; sales totals and real-world signals feed both.
  "research.ad_copy.approve": ["research", "marketing"], "marketing.insight": ["research", "marketing"], "learning.record_signal": ["research", "marketing"],
  // Playbooks are written in research and marketing and read in sales.
  "playbooks.read": ["sales", "research", "marketing"],
  // AI agents (Run) and the Hiring pack that runs on them.
  "run.workspace": ["agents"], "run.manage": ["agents"], "run.approve": ["agents"], "hiring.manage": ["agents"], "hiring.review": ["agents"],
};

/** Reads the database value. Unknown names are dropped, so a stale or damaged list can only take access away. */
export function readServices(raw: unknown): readonly Service[] | null {
  if (raw === null || raw === undefined) return null;
  if (!Array.isArray(raw)) return [];
  return SERVICES.filter((s) => raw.includes(s));
}

/** Whether the person has a service: no list means no limit. */
export function hasService(services: Services, service: Service): boolean {
  return !services || services.includes(service);
}

/** Whether the person's services allow a permission (any one of its services is enough). */
export function serviceAllowed(services: Services, perm: Permission): boolean {
  const need = PERMISSION_SERVICES[perm];
  if (!need || !services) return true;
  return need.some((s) => services.includes(s));
}

/**
 * Sections of the app and the services they belong to, for the request guard (defence in depth: every page and action
 * also checks its own permission). The first matching rule wins. Paths no rule covers need no service; the product rules
 * in ./entitlements already refuse paths they don't know.
 */
export const SERVICE_ROUTE_RULES: readonly (readonly [RegExp, readonly Service[]])[] = [
  [/^\/sales(\/|$)/, ["sales"]],
  [/^\/app\/sales(\/|$)/, ["sales"]],
  [/^\/api\/calls(\/|$)/, ["sales"]],
  [/^\/marketing\/(research|experiments|personas)(\/|$)/, ["research"]],
  [/^\/marketing\/(campaigns|ads|approvals)(\/|$)/, ["marketing"]],
  [/^\/marketing\/playbooks(\/|$)/, ["sales", "research", "marketing"]],
  [/^\/marketing(\/|$)/, ["research", "marketing"]],
  [/^\/app\/research(\/|$)/, ["research"]],
  [/^\/api\/research(\/|$)/, ["research"]],
  [/^\/sms(\/|$)/, ["sms"]],
  [/^\/app\/(today|results|agents|approvals|specialist)(\/|$)/, ["agents"]],
];

/** Whether the person's services allow opening a path. */
export function servicePathAllowed(services: Services, path: string): boolean {
  if (!services) return true;
  const clean = path.split(/[?#]/)[0] || "/";
  for (const [re, need] of SERVICE_ROUTE_RULES) if (re.test(clean)) return need.some((s) => services.includes(s));
  return true;
}

/** "Sales, Calls" for screens and the audit log; "None" for an empty list and "Everything" for no limit. */
export function serviceList(services: Services): string {
  if (!services) return "Everything";
  return services.map((s) => SERVICE_INFO[s].label).join(", ") || "None";
}
