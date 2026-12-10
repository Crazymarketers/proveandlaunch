/**
 * Product entitlements: which of the three products a business has switched on, and what each one unlocks.
 *
 * - Prove is research (the marketing workspace, experiments, ads, learning).
 * - Launch is sales (the sales app, sales setup, invoicing from the selling screens).
 * - Run is agents (Today, Results, Agents, Approvals, Specialist).
 *
 * The switches live on identity.tenants.products (migration 0068) and only the platform changes them. Every check is on
 * the server: `can()` in ./permissions refuses a permission whose product is off, and the request guard
 * (shared/security/guard.ts) refuses a page, action or API route whose section belongs to a product that is off. Screens
 * use `navFor()` only to leave out links that would be refused anyway. Later stages (agents, marketplace, results,
 * cross-product events) reuse `entitled()`, `assertEntitled()` and `pathProducts()` rather than reading the switches.
 */

import { ForbiddenError } from "./errors";
import type { Permission } from "./permissions";

/** The three products, in the order screens list them. */
export const PRODUCTS = ["prove", "launch", "run"] as const;
/** One product. */
export type Product = (typeof PRODUCTS)[number];
/** A business's switches: every product, on or off. */
export type Products = Record<Product, boolean>;

/** How screens name each product: its brand name, the plain word sign-up uses, and one line about it. */
export const PRODUCT_INFO: Record<Product, { name: string; plain: string; blurb: string }> = {
  prove: { name: "Prove", plain: "Research", blurb: "Test ideas, ads and markets on simulated buyers before you spend" },
  launch: { name: "Launch", plain: "Sales", blurb: "Find prospects, call, email and run the pipeline" },
  run: { name: "Run", plain: "Agents", blurb: "Industry agents answer, book, follow up and report, with a named specialist" },
};

/** What a new business gets when nothing else is said (the database default too). */
export const DEFAULT_PRODUCTS: Products = { prove: false, launch: true, run: false };
/** Nothing switched on: what an actor carries when its business row has no valid switches (refuses every product). */
export const NO_PRODUCTS: Products = { prove: false, launch: false, run: false };

/**
 * Reads the switches from the database value. Anything that isn't a boolean counts as off, so a damaged row refuses
 * rather than allows. The legacy keys (ideas, sales) are read only if the new ones are missing.
 */
export function readProducts(raw: unknown): Products {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...NO_PRODUCTS };
  const r = raw as Record<string, unknown>;
  const pick = (k: string, legacy?: string) => (typeof r[k] === "boolean" ? (r[k] as boolean) : legacy && typeof r[legacy] === "boolean" ? (r[legacy] as boolean) : false);
  return { prove: pick("prove", "ideas"), launch: pick("launch", "sales"), run: pick("run") };
}

/** Whether at least one product is on. */
export const hasAnyProduct = (p: Products): boolean => PRODUCTS.some((k) => p[k]);
/** The products that are on, in screen order. */
export const productsOn = (p: Products): Product[] => PRODUCTS.filter((k) => p[k]);
/** Whether `only` is the single product switched on (a Run-only business, for example). */
export const isOnly = (p: Products, only: Product): boolean => productsOn(p).join() === only;
/** "Prove, Run" for screens and the audit log. */
export const productList = (p: Products): string => productsOn(p).map((k) => PRODUCT_INFO[k].name).join(", ") || "None";

/**
 * Which products a permission needs: any one of them is enough. null means no product (account, team, billing and
 * settings work for every business). Typed over every permission, so a new permission can't be added without saying.
 */
export const PERMISSION_PRODUCTS: Record<Permission, readonly Product[] | null> = {
  "platform.console": null, "business.manage_all": null, "integrations.manage": null, "plans.manage": null, "audit.read_all": null,
  "privacy.manage": null, "platform.research": null, "platform.agents": null,
  "business.read_own": null, "business.settings": null, "billing.manage": null, "team.manage": null, "audit.read_own": null,
  "integrations.connect": null, "payments.manage": null,
  // Launch (sales)
  "sales.workspace": ["launch"], "payments.invoice": ["launch"],
  // Run (agents): the Hiring pack
  "hiring.manage": ["run"], "hiring.review": ["run"],
  // Prove (research and the marketing workspace)
  "research.workspace": ["prove"], "marketing.workspace": ["prove"], "marketing.submit": ["prove"], "marketing.approve": ["prove"],
  "research.approve": ["prove"], "marketing.budget.read": ["prove"], "marketing.budget.set": ["prove"], "marketing.insight": ["prove"],
  "learning.record_signal": ["prove"], "ads.launch": ["prove"], "ads.report": ["prove"], "research.results.view": ["prove"],
  "research.outcome.run": ["prove"], "research.outcome.approve_round": ["prove"], "research.chat": ["prove"],
  "research.ad_copy.approve": ["prove"], "research.owner_summary": ["prove"],
  // Playbooks are written in Prove and read in Launch, so either product opens them.
  "playbooks.read": ["prove", "launch"],
  // Run (agents)
  "run.workspace": ["run"], "run.manage": ["run"], "run.approve": ["run"],
};

/** Whether the switches allow a permission. Undefined switches belong to trusted internal callers (see Actor). */
export function entitled(products: Products | undefined, perm: Permission): boolean {
  const need = PERMISSION_PRODUCTS[perm];
  if (!need || !products) return true;
  return need.some((k) => products[k] === true);
}

/** Throws ForbiddenError (a 403) when a product the permission needs is switched off. */
export function assertEntitled(products: Products | undefined, perm: Permission): void {
  if (!entitled(products, perm)) throw new ForbiddenError(perm);
}

/** Whether a product is on: for event consumers and later stages that act for a business with no person signed in. */
export function hasProduct(products: Products, product: Product): boolean {
  return products[product] === true;
}

/**
 * Every section of the app and which product it belongs to. The first matching rule wins, so specific sections come
 * first. `null` means the section needs no product. A path that matches no rule is refused for a business (fail closed);
 * tests/identity/entitlement-routes.test.ts checks that every page and API route in app/ matches a rule.
 */
export const ROUTE_RULES: readonly (readonly [RegExp, readonly Product[] | null])[] = [
  [/^\/sales(\/|$)/, ["launch"]],
  [/^\/app\/sales(\/|$)/, ["launch"]],
  [/^\/api\/calls(\/|$)/, ["launch"]],
  [/^\/marketing(\/|$)/, ["prove"]],
  [/^\/app\/research(\/|$)/, ["prove"]],
  [/^\/api\/research(\/|$)/, ["prove"]],
  [/^\/app\/(today|results|agents|approvals|specialist)(\/|$)/, ["run"]],
  // Every business: the dashboard, team, billing, settings and activity; the platform console; sign-in and its relatives.
  [/^\/app(\/|$)/, null],
  [/^\/console(\/|$)/, null],
  [/^\/api\/(calendar|company-mail|console|health|jobs|oauth|stripe|webhooks)(\/|$)/, null],
  [/^\/(sign-in|sign-up|sales-sign-in|staff-sign-in|invite|reset|setup|opt-out|terms)(\/|$)/, null],
  [/^\/$/, null],
];

/** The products a path needs (any one is enough), null for none, or "unknown" when no rule covers it. */
export function pathProducts(path: string): readonly Product[] | null | "unknown" {
  const clean = path.split(/[?#]/)[0] || "/";
  for (const [re, need] of ROUTE_RULES) if (re.test(clean)) return need;
  return "unknown";
}

/** Whether a business with these switches may open the path. Unknown paths are refused. */
export function pathAllowed(products: Products, path: string): boolean {
  const need = pathProducts(path);
  if (need === "unknown") return false;
  return !need || need.some((k) => products[k]);
}

/** One link in the owner's menu. */
export type NavLink = { href: string; label: string };
const OWNER_NAV: readonly (NavLink & { needs: readonly Product[] | null; runOnly?: "hide" })[] = [
  { href: "/app", label: "Dashboard", needs: null, runOnly: "hide" },
  { href: "/app/today", label: "Today", needs: ["run"] },
  { href: "/app/results", label: "Results", needs: ["run"] },
  { href: "/app/agents", label: "Agents", needs: ["run"] },
  { href: "/app/approvals", label: "Approvals", needs: ["run"] },
  { href: "/app/specialist", label: "Specialist", needs: ["run"] },
  { href: "/app/team", label: "Team", needs: null, runOnly: "hide" },
  { href: "/app/sales", label: "Sales", needs: ["launch"] },
  { href: "/app/research", label: "Research", needs: ["prove"] },
  { href: "/marketing", label: "Marketing", needs: ["prove"] },
  { href: "/app/settings", label: "Settings", needs: null },
  { href: "/app/billing", label: "Billing", needs: null },
  { href: "/app/activity", label: "Activity", needs: null, runOnly: "hide" },
];

/**
 * The owner's menu for these switches. A Run-only business sees exactly Today, Results, Agents, Approvals, Specialist,
 * Settings and Billing; other businesses see the sections of every product they have.
 */
export function navFor(products: Products): NavLink[] {
  const runOnly = isOnly(products, "run");
  return OWNER_NAV.filter((n) => (!n.needs || n.needs.some((k) => products[k])) && !(runOnly && n.runOnly === "hide")).map(({ href, label }) => ({ href, label }));
}

/** Where an owner lands after signing in: Today for a Run-only business, the dashboard otherwise. */
export function ownerHome(products: Products): string {
  return isOnly(products, "run") ? "/app/today" : "/app";
}
