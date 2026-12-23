/**
 * Jobs: one person can do several at once (owner, 22 Dec 2026: "what the staff or department sees depends on a button
 * that we switch on or off; all these people can be one person based on the feature we switch on or off"). This replaces
 * the 20 December rule that a person works in one department and services only narrow it (decision 0007).
 *
 * A person has a main role (identity.users.role, what the team list shows) and any other roles the owner switched on
 * (identity.users.also_roles, migration 0125). Switching on a service their main role doesn't include adds the ordinary
 * role of that department; the owner can raise it to a manager or head.
 *
 * Each request acts in exactly one of them, chosen by the section being opened: sales pages in their sales job, research
 * pages in their research job. Both `can()` and the database's department rules then see one ordinary role, so nothing
 * about what a department may read had to be loosened, and the audit log names the job the person was doing. Picking a
 * section can never give more than the owner did: every candidate is a role they hold.
 *
 * Browser-safe: Team → person uses the same lists.
 */
import { MARKETING_ROLES, RESEARCH_ROLES, SELLER_ROLES, roleAllows, servicesForRole, sellsHere, type Actor, type AssignableRole, type Permission, type Role } from "./permissions";
import { SERVICES, type Service } from "./services";
import type { Products } from "./entitlements";

/** A department an owner can switch on for someone. */
export type Department = "sales" | "research" | "marketing";
/** Each department's roles, from its ordinary role to its head: the choices under a switched-on service. */
export const DEPARTMENT_ROLES: Record<Department, readonly AssignableRole[]> = {
  sales: ["sales", "sales_manager", "co_admin_sales"], research: ["research", "co_admin_research"], marketing: ["marketing_member", "marketing_lead"],
};
const DEPARTMENTS = Object.keys(DEPARTMENT_ROLES) as Department[];
/** The department a role belongs to; null for owners, front desk and platform staff. */
export const departmentFor = (role: string): Department | null => DEPARTMENTS.find((d) => (DEPARTMENT_ROLES[d] as readonly string[]).includes(role)) ?? null;
/** The ordinary role that gives a service to someone who lacks it. Texting comes with every role; agents stay with owners. */
export const SERVICE_JOB: Partial<Record<Service, AssignableRole>> = { sales: "sales", voice: "sales", research: "research", marketing: "marketing_member" };

/** Everyone's jobs, main role first. Unknown names from the database are dropped, so damage can only take access away. */
export function jobsOf(role: Role, also: unknown): Role[] {
  if (role === "owner" || role === "super_admin" || !Array.isArray(also)) return [role];
  return [...new Set<Role>([role, ...also.filter((r): r is AssignableRole => departmentFor(String(r)) !== null)])];
}
/** Whether any of a person's jobs can hold leads. */
export const sells = (u: { role: string; jobs?: readonly string[] }): boolean => (u.jobs ?? [u.role]).some((r) => sellsHere(r));

// Which jobs a section prefers, strongest first. Marketing leads can do everything research heads do, so they come first there.
const LEADS_FIRST: readonly Role[] = ["marketing_lead", "co_admin_sales", "sales_manager", "co_admin_research"];
const SALES: readonly Role[] = [...SELLER_ROLES], RESEARCH: readonly Role[] = ["marketing_lead", ...RESEARCH_ROLES, "marketing_member"], MARKETING: readonly Role[] = [...MARKETING_ROLES, ...RESEARCH_ROLES];
const SECTIONS: readonly (readonly [RegExp, readonly Role[]])[] = [
  [/^\/(sales|app\/sales|api\/calls)(\/|$)/, SALES],
  [/^\/(marketing\/(research|experiments|personas|consent|learning)|api\/research)(\/|$)/, RESEARCH],
  [/^\/marketing(\/|$)/, MARKETING],
  // A lead sees their department's texts; anyone else only their own, whichever job they are in.
  [/^\/sms(\/|$)/, LEADS_FIRST],
];

/** The job a person does this request in: the section's own first, then their main role, then any that may do it. */
export function actingRole(jobs: readonly Role[], perm: Permission, path?: string): Role {
  if (jobs.length === 1) return jobs[0];
  const prefer = SECTIONS.find(([re]) => re.test(path ?? ""))?.[1] ?? [];
  const order = [...prefer.filter((r) => jobs.includes(r)), ...jobs];
  return order.find((r) => roleAllows(r, perm)) ?? jobs[0];
}

/** The services someone's jobs give them, in screen order. */
export function servicesForJobs(jobs: readonly Role[], products: Products): Service[] {
  const has = new Set(jobs.flatMap((r) => servicesForRole(r, products)));
  return SERVICES.filter((s) => has.has(s));
}

/**
 * The extra roles to store for a choice of services: the levels the owner picked in departments that are switched on,
 * then the ordinary role for any chosen service that still isn't covered. A main role's own department is changed with
 * "Change role", never here, so nobody holds two levels of one department.
 */
export function alsoRolesFor(main: Role, services: readonly Service[], levels: readonly AssignableRole[], products: Products): AssignableRole[] {
  const also: AssignableRole[] = [];
  for (const d of DEPARTMENTS) {
    const chosen = d === "sales" ? services.includes("sales") || services.includes("voice") : services.includes(d);
    const level = levels.find((r) => departmentFor(r) === d);
    if (chosen && level && departmentFor(main) !== d) also.push(level);
  }
  for (const s of services) {
    const job = SERVICE_JOB[s];
    if (job && !servicesForJobs([main, ...also], products).includes(s)) also.push(job);
  }
  return also;
}

/** The same person in each of their jobs, for lists that show everything they may open (the menu). */
export const inEachJob = (actor: Actor): Actor[] => (actor.jobs?.length ? actor.jobs : [actor.role]).map((role) => ({ ...actor, role }));
