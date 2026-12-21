/**
 * Product entitlements: which products a business has switched on, and what each one unlocks.
 *
 * - Prove is research (the marketing workspace, experiments, ads, learning). People call it "test ideas".
 * - Launch is sales (the sales app, sales setup, invoicing from the selling screens).
 * - Run is AI agents (Today, Results, Agents, Approvals, Specialist).
 * - SMS is an add-on, not an app of its own (decided 2026-12-08): it turns texting on (the carrier registration and
 *   texts to people) inside Launch now and inside Run's agents later. It has no pages, so it never counts as "the one
 *   product a business needs", and it can only be on while Launch or Run is ({@link smsHome}).
 *
 * The switches live on identity.tenants.products (migrations 0068 and 0076) and only the platform changes them. Every
 * check is on the server: `can()` in ./permissions refuses a permission whose product is off, and the request guard
 * (shared/security/guard.ts) refuses a page, action or API route whose section belongs to a product that is off. Screens
 * use `navFor()` only to leave out links that would be refused anyway. Later stages (agents, marketplace, results,
 * cross-product events) reuse `entitled()`, `assertEntitled()` and `pathProducts()` rather than reading the switches.
 */

import { ForbiddenError } from "./errors";
import type { Permission } from "./permissions";

/** The three apps: each has its own screens, and a business always has at least one on. */
export const APPS = ["prove", "launch", "run"] as const;
/** One app. */
export type App = (typeof APPS)[number];
/** Every product the platform switches, in the order screens list them: the three apps, then the SMS add-on. */
export const PRODUCTS = [...APPS, "sms"] as const;
/** One product. */
export type Product = (typeof PRODUCTS)[number];
/**
 * A business's switches. `sms` is optional in the type so rows and fixtures written before SMS existed still read; a
 * missing value means off (`readProducts` always fills it in).
 */
export type Products = Record<App, boolean> & { sms?: boolean };

/** How screens name each product: its brand name, the plain words people use, and one line about it. */
export const PRODUCT_INFO: Record<Product, { name: string; plain: string; blurb: string }> = {
  prove: { name: "Prove", plain: "Test ideas", blurb: "Test ideas, ads and markets on simulated buyers before you spend" },
  launch: { name: "Launch", plain: "Sales", blurb: "Find prospects, call, email and run the pipeline" },
  run: { name: "Run", plain: "AI agents", blurb: "Industry agents answer, book, follow up and report, with a named specialist" },
  sms: { name: "SMS", plain: "Texting", blurb: "Text prospects and customers from a registered business number" },
};

/** What a new business gets when nothing else is said (the database default too). */
export const DEFAULT_PRODUCTS: Products = { prove: false, launch: true, run: false, sms: false };
/** Nothing switched on: what an actor carries when its business row has no valid switches (refuses every product). */
export const NO_PRODUCTS: Products = { prove: false, launch: false, run: false, sms: false };

/**
 * Reads the switches from the database value. Anything that isn't a boolean counts as off, so a damaged row refuses
 * rather than allows. The legacy keys (ideas, sales) are read only if the new ones are missing.
 */
export function readProducts(raw: unknown): Products {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...NO_PRODUCTS };
  const r = raw as Record<string, unknown>;
  const pick = (k: string, legacy?: string) => (typeof r[k] === "boolean" ? (r[k] as boolean) : legacy && typeof r[legacy] === "boolean" ? (r[legacy] as boolean) : false);
  return { prove: pick("prove", "ideas"), launch: pick("launch", "sales"), run: pick("run"), sms: pick("sms") };
}

/** Whether at least one app is on. SMS alone doesn't count: it has no screens of its own. */
export const hasAnyProduct = (p: Products): boolean => APPS.some((k) => p[k]);
/** Whether SMS has somewhere to text from: Launch (texts to leads) or Run (agents' texts). */
export const smsHome = (p: Products): boolean => p.launch || p.run;
/** The products that are on, in screen order. */
export const productsOn = (p: Products): Product[] => PRODUCTS.filter((k) => p[k] === true);
/** Whether `only` is the single app switched on (a Run-only business, for example). The SMS add-on doesn't count. */
export const isOnly = (p: Products, only: App): boolean => APPS.filter((k) => p[k]).join() === only;
/** "Prove, Run" for screens and the audit log. */
export const productList = (p: Products): string => productsOn(p).map((k) => PRODUCT_INFO[k].name).join(", ") || "None";

/**
 * Which products a permission needs: any one of them is enough. null means no product (account, team, billing and
 * settings work for every business). Typed over every permission, so a new permission can't be added without saying.
 */
export const PERMISSION_PRODUCTS: Record<Permission, readonly Product[] | null> = {
  "platform.console": null, "business.manage_all": null, "integrations.manage": null, "plans.manage": null, "audit.read_all": null,
  "privacy.manage": null, "platform.research": null, "platform.agents": null, "platform.sms.manage": null, "platform.staff.manage": null, "platform.security": null, "platform.voice.manage": null,
  "business.read_own": null, "business.settings": null, "billing.manage": null, "team.manage": null, "audit.read_own": null,
  "integrations.connect": null, "payments.manage": null,
  // Launch (sales)
  "sales.workspace": ["launch"], "sales.team": ["launch"], "payments.invoice": ["launch"], "calls.make": ["launch"],
  // Run (agents): the Hiring pack
  "hiring.manage": ["run"], "hiring.review": ["run"],
  // Prove (research and the marketing workspace)
  "research.workspace": ["prove"], "marketing.workspace": ["prove"], "marketing.submit": ["prove"], "marketing.approve": ["prove"],
  "research.approve": ["prove"], "marketing.budget.read": ["prove"], "marketing.budget.set": ["prove"], "marketing.insight": ["prove"],
  "learning.record_signal": ["prove"], "ads.launch": ["prove"], "ads.report": ["prove"], "research.results.view": ["prove"],
  "research.outcome.run": ["prove"], "research.outcome.approve_round": ["prove"], "research.chat": ["prove"], "research.rerun.ask": ["prove"], "research.rerun.start": ["prove"],
  "research.ad_copy.approve": ["prove"], "research.owner_summary": ["prove"],
  // Playbooks are written in Prove and read in Launch, so either product opens them.
  "playbooks.read": ["prove", "launch"],
  // Run (agents)
  "run.workspace": ["run"], "run.manage": ["run"], "run.approve": ["run"],
  // SMS (the texting add-on): texts to people and the carrier registration texting needs.
  "texting.send": ["sms"], "texting.manage": ["sms"],
  // The SMS gateway's bulk sending and set-up (Marketing department): the same add-on switch.
  "sms.send": ["sms"], "sms.manage": ["sms"], "sms.allocate": ["sms"],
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
  // SMS is its own area (owner, 14 Dec 2026): the add-on alone opens it.
  [/^\/sms(\/|$)/, ["sms"]],
  [/^\/app\/research(\/|$)/, ["prove"]],
  [/^\/api\/research(\/|$)/, ["prove"]],
  [/^\/app\/(today|results|agents|approvals|specialist)(\/|$)/, ["run"]],
  // Every business: the dashboard, team, billing, settings and activity; the platform console; sign-in and its relatives.
  [/^\/app(\/|$)/, null],
  [/^\/console(\/|$)/, null],
  [/^\/api\/(calendar|company-mail|console|health|jobs|oauth|ops|payments|stripe|ussd|voice|webhooks)(\/|$)/, null],
  // Our own test handsets' forwarding app (migration 0119): no business, it proves itself with the handset's key.
  [/^\/api\/sms\/handsets$/, null],
  [/^\/(sign-in|sign-up|sales-sign-in|staff-sign-in|invite|reset|setup|opt-out|terms)(\/|$)/, null],
  // The public SMS API reference: no business data, open before an account exists, like every competitor's docs.
  [/^\/developers\/sms-api$/, null],
  // A newsletter's open, click and unsubscribe links and the unsubscribe page (BetaSMS spec 5b): the reader has no product.
  [/^\/(api\/nl|unsubscribe)\//, null],
  [/^\/$/, null],
  // The installable app's manifest and icons (BetaSMS spec phase 4b): no business data, every product.
  [/^\/(manifest\.webmanifest|icons\/)/, null],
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
  { href: "/sms", label: "SMS", needs: ["sms"] },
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
