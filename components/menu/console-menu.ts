/**
 * The super admin console's menu: the same five products as the business app (Prove, Launch, Run, Messaging, Voice), then
 * the platform they all share (owner, 22 Dec 2026, decision 0006). What staff can't do yet is marked Soon and has no link.
 *
 * The messaging area has 22 tabs in five groups: the side menu lists the groups and each page shows only its own group's
 * tabs (app/console/sms/SmsTabs.tsx).
 */
import { can, type Actor, type Permission } from "@/platform/identity/permissions";
import type { MenuItem, MenuSection } from "./types";

const SMS: Permission = "platform.sms.manage";
const BIZ: Permission = "business.manage_all";

/** Every messaging page of the console, in its group: tab key, address, label and the permission the page checks. */
export const MESSAGING_GROUPS = [
  { key: "messaging.traffic", label: "Live traffic", tabs: [
    ["overview", "/console/sms", "Overview", SMS], ["traffic", "/console/sms/traffic", "Traffic", SMS], ["queues", "/console/sms/queues", "Queues & speed", SMS],
  ] },
  { key: "messaging.routes", label: "Partners & routes", tabs: [
    ["partners", "/console/sms/partners", "Partners", SMS], ["routes", "/console/sms/routes", "Routes & prices", SMS], ["connections", "/console/sms/connections", "SMPP & HTTP", SMS],
    ["lookups", "/console/sms/lookups", "Number lookups", SMS], ["handsets", "/console/sms/handsets", "Test handsets", SMS],
  ] },
  { key: "messaging.rules", label: "Senders & rules", tabs: [
    ["senders", "/console/sms/senders", "Sender IDs", SMS], ["countries", "/console/sms/countries", "Replies by country", SMS],
    ["words", "/console/sms/words", "Spam words", SMS], ["numbers", "/console/sms/numbers", "Unreachable numbers", SMS],
  ] },
  { key: "messaging.channels", label: "Voice, email & more", tabs: [
    ["voice", "/console/sms/voice", "Voice SMS", SMS], ["email", "/console/sms/email", "Email newsletters", SMS],
    ["ussd", "/console/sms/ussd", "USSD", SMS], ["bills", "/console/sms/bills", "Airtime & bills", SMS],
  ] },
  { key: "messaging.credits", label: "Customers & credits", tabs: [
    ["wallet", "/console/sms/wallet", "Wallet & promos", BIZ], ["resellers", "/console/sms/resellers", "Resellers", BIZ], ["kyc", "/console/sms/kyc", "ID checks", BIZ],
    ["features", "/console/sms/features", "Feature switches", SMS], ["notices", "/console/sms/notices", "Banners & alerts", SMS], ["support", "/console/sms/support", "Support", SMS],
  ] },
] as const satisfies readonly { key: string; label: string; tabs: readonly (readonly [string, string, string, Permission])[] }[];

/** Which messaging tab is open. */
export type SmsTab = (typeof MESSAGING_GROUPS)[number]["tabs"][number][0];

type Page = MenuItem & { perm: Permission };
const PRODUCTS = "Products", SHARED = "Shared platform";
const SECTIONS: readonly (Omit<MenuSection, "href" | "items"> & { items: readonly Page[] })[] = [
  { key: "home", label: "Overview", icon: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z", bases: ["/console"], items: [
    { key: "home.overview", label: "Overview", href: "/console", exact: true, also: ["/console/revenue"], perm: "platform.console" },
  ] },
  { key: "prove", label: "Prove", sub: "Research", heading: PRODUCTS, icon: "M9 3h6M10 3v6l-5 9a2 2 0 0 0 1.7 3h10.6a2 2 0 0 0 1.7-3l-5-9V3M7.5 15h9", bases: [], items: [
    { key: "prove.engines", label: "Research engines", href: "/console/research", perm: "platform.research" },
    { key: "prove.accuracy", label: "Engine accuracy", href: "/console/learning", perm: "platform.research" },
  ] },
  { key: "launch", label: "Launch", sub: "Sales and marketing", heading: PRODUCTS, icon: "M4 10v4h4l6 4V6L8 10zM18 9a4 4 0 0 1 0 6", bases: [], items: [
    { key: "launch.routing", label: "Provider routing", href: "/console/routing", perm: "integrations.manage" },
    { key: "launch.calling", label: "Calling and texting", href: "/console/integrations/calling", perm: "integrations.manage" },
  ] },
  { key: "run", label: "Run", sub: "AI agents", heading: PRODUCTS, icon: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z", bases: [], items: [],
    soon: [{ key: "run.names", label: "Agent names" }, { key: "run.packs", label: "Agent packs" }, { key: "run.limits", label: "Agent limits" }] },
  { key: "messaging", label: "Messaging", sub: "SMS, voice SMS, email", heading: PRODUCTS, icon: "M4 5h16v11H9l-5 4zM8 10h8M8 13h5", bases: ["/console/sms"], items: [] },
  { key: "voice", label: "Voice", sub: "Call center", heading: PRODUCTS, icon: "M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2", bases: [], items: [
    { key: "voice.network", label: "Voice network", href: "/console/voice", perm: "platform.voice.manage" },
  ], soon: [{ key: "voice.centers", label: "Call centers" }, { key: "voice.fraud", label: "Fraud checks" }, { key: "voice.quality", label: "Call quality" }] },
  { key: "customers", label: "Customers", heading: SHARED, icon: "M4 20V6l8-3 8 3v14M9 20v-5h6v5", bases: [], items: [
    { key: "customers.businesses", label: "Businesses", href: "/console/businesses", perm: BIZ },
    { key: "customers.oversight", label: "Customer data oversight", href: "/console/oversight", perm: BIZ },
    { key: "customers.privacy", label: "Opt-outs & deletion", href: "/console/privacy", perm: "privacy.manage" },
  ] },
  { key: "plans", label: "Plans & partners", heading: SHARED, icon: "M3 7l9-4 9 4-9 4zM3 12l9 4 9-4M3 17l9 4 9-4", bases: [], items: [
    { key: "plans.products", label: "Products & partners", href: "/console/products", perm: "integrations.manage" },
    { key: "plans.releases", label: "Releases & switches", href: "/console/releases", perm: BIZ },
    { key: "plans.pricing", label: "Plans & pricing", href: "/console/plans", perm: "plans.manage" },
    { key: "plans.integrations", label: "Integrations", href: "/console/integrations", perm: "integrations.manage" },
  ] },
  { key: "safety", label: "Safety & staff", heading: SHARED, icon: "M12 3l8 3v6c0 4.5-3.4 8.2-8 9-4.6-.8-8-4.5-8-9V6z", bases: [], items: [
    { key: "safety.alerts", label: "Security alerts", href: "/console/security", perm: "platform.console" },
    { key: "safety.health", label: "System health", href: "/console/health", perm: "platform.console" },
    { key: "safety.staff", label: "Staff & sign-out", href: "/console/staff", perm: "platform.console" },
    { key: "safety.audit", label: "Audit log", href: "/console/audit", perm: "audit.read_all" },
  ] },
];

/** The console menu for this staff member: a staff role sees only the areas it can open (migration 0098). */
export function consoleMenu(actor: Actor, openAlerts = 0): MenuSection[] {
  const messaging: Page[] = MESSAGING_GROUPS.flatMap((g) => {
    const open = g.tabs.filter((t) => can(actor, t[3]));
    // The group opens on the first page this person may see, and lights up for every page in it.
    return open.length ? [{ key: g.key, label: g.label, href: open[0][1], exact: true, also: g.tabs.filter((t) => t[1] !== "/console/sms").map((t) => t[1]), perm: open[0][3] }] : [];
  });
  return SECTIONS.flatMap((s) => {
    const items = (s.key === "messaging" ? messaging : s.items).filter((i) => can(actor, i.perm))
      .map(({ perm, ...i }) => (void perm, i.href === "/console/security" && openAlerts > 0 ? { ...i, count: openAlerts, countLabel: "open" } : i));
    // What is coming is for people who run the whole platform; a limited staff role sees only what it can open.
    const soon = actor.staffPerms ? [] : s.soon ?? [];
    if (!items.length && !soon.length) return [];
    // An area with one page is that page: a heading over a single entry would only add a click.
    const single = s.items.length === 1 && !soon.length;
    return [{ ...s, soon, href: items[0]?.href, bases: single ? [...s.bases, items[0].href, ...(items[0].also ?? [])] : s.bases, items: single ? [] : items }];
  });
}

/** Pages people search for that have no menu entry of their own. */
const DEEPER: readonly (readonly [string, string, Permission])[] = [
  ["Revenue & margin", "/console/revenue", "plans.manage"], ["Create a business", "/console/businesses/new", BIZ], ["Credit balances", "/console/plans/credits", "plans.manage"],
  ["Keys & webhooks", "/console/integrations/keys", "integrations.manage"], ["Support access", "/console/oversight/access", BIZ],
];

/** Every console page this person can open, by name: the search box and the title in the top bar both read it. */
export function consolePages(actor: Actor): [string, string][] {
  return [
    ...SECTIONS.flatMap((s) => s.items.map((i) => [i.label, i.href, i.perm] as const)),
    ...DEEPER,
    ...MESSAGING_GROUPS.flatMap((g) => g.tabs.map((t) => [t[0] === "overview" ? "Messaging overview" : t[2], t[1], t[3]] as const)),
  ].filter(([, , perm]) => can(actor, perm)).map(([label, href]) => [label, href]);
}
