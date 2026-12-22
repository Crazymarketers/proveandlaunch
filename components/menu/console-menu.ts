/**
 * The super admin console's menu: seven areas instead of sixteen loose links, with the same headings the business app
 * uses (Research, Messaging, Voice) so staff and customers call a thing by the same name (owner, 22 Dec 2026).
 *
 * The messaging area had 22 tabs in one strip. They are now five groups: the side menu lists the groups and each page
 * shows only its own group's tabs (app/console/sms/SmsTabs.tsx).
 */
import { can, type Actor, type Permission } from "@/modules/identity/permissions";
import type { MenuItem, MenuSection } from "./types";

const SMS: Permission = "platform.sms.manage";
const BIZ: Permission = "business.manage_all";

/** Every messaging page of the console, in its group: tab key, address, label and the permission the page checks. */
export const MESSAGING_GROUPS = [
  { label: "Live traffic", tabs: [
    ["overview", "/console/sms", "Overview", SMS], ["traffic", "/console/sms/traffic", "Traffic", SMS], ["queues", "/console/sms/queues", "Queues & speed", SMS],
  ] },
  { label: "Partners & routes", tabs: [
    ["partners", "/console/sms/partners", "Partners", SMS], ["routes", "/console/sms/routes", "Routes & prices", SMS], ["connections", "/console/sms/connections", "SMPP & HTTP", SMS],
    ["lookups", "/console/sms/lookups", "Number lookups", SMS], ["handsets", "/console/sms/handsets", "Test handsets", SMS],
  ] },
  { label: "Senders & rules", tabs: [
    ["senders", "/console/sms/senders", "Sender IDs", SMS], ["countries", "/console/sms/countries", "Replies by country", SMS],
    ["words", "/console/sms/words", "Spam words", SMS], ["numbers", "/console/sms/numbers", "Unreachable numbers", SMS],
  ] },
  { label: "Voice, email & more", tabs: [
    ["voice", "/console/sms/voice", "Voice SMS", SMS], ["email", "/console/sms/email", "Email newsletters", SMS],
    ["ussd", "/console/sms/ussd", "USSD", SMS], ["bills", "/console/sms/bills", "Airtime & bills", SMS],
  ] },
  { label: "Customers & credits", tabs: [
    ["wallet", "/console/sms/wallet", "Wallet & promos", BIZ], ["resellers", "/console/sms/resellers", "Resellers", BIZ], ["kyc", "/console/sms/kyc", "ID checks", BIZ],
    ["features", "/console/sms/features", "Feature switches", SMS], ["notices", "/console/sms/notices", "Banners & alerts", SMS], ["support", "/console/sms/support", "Support", SMS],
  ] },
] as const satisfies readonly { label: string; tabs: readonly (readonly [string, string, string, Permission])[] }[];

/** Which messaging tab is open. */
export type SmsTab = (typeof MESSAGING_GROUPS)[number]["tabs"][number][0];

type Page = MenuItem & { perm: Permission };
const SECTIONS: readonly (Omit<MenuSection, "href" | "items"> & { items: readonly Page[] })[] = [
  { key: "home", label: "Overview", icon: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z", bases: ["/console"], items: [
    { label: "Overview", href: "/console", exact: true, also: ["/console/revenue"], perm: "platform.console" },
  ] },
  { key: "customers", label: "Customers", icon: "M4 20V6l8-3 8 3v14M9 20v-5h6v5", bases: [], items: [
    { label: "Businesses", href: "/console/businesses", perm: BIZ },
    { label: "Customer data oversight", href: "/console/oversight", perm: BIZ },
    { label: "Opt-outs & deletion", href: "/console/privacy", perm: "privacy.manage" },
  ] },
  { key: "products", label: "Products & pricing", icon: "M3 7l9-4 9 4-9 4zM3 12l9 4 9-4M3 17l9 4 9-4", bases: [], items: [
    { label: "Products & partners", href: "/console/products", perm: "integrations.manage" },
    { label: "Plans & pricing", href: "/console/plans", perm: "plans.manage" },
    { label: "Integrations", href: "/console/integrations", perm: "integrations.manage" },
    { label: "Provider routing", href: "/console/routing", perm: "integrations.manage" },
  ] },
  { key: "research", label: "Research", icon: "M9 3h6M10 3v6l-5 9a2 2 0 0 0 1.7 3h10.6a2 2 0 0 0 1.7-3l-5-9V3M7.5 15h9", bases: [], items: [
    { label: "Research engines", href: "/console/research", perm: "platform.research" },
    { label: "Engine accuracy", href: "/console/learning", perm: "platform.research" },
  ] },
  { key: "messaging", label: "Messaging", icon: "M4 5h16v11H9l-5 4zM8 10h8M8 13h5", bases: ["/console/sms"], items: [] },
  { key: "voice", label: "Voice", icon: "M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2", bases: [], items: [
    { label: "Voice network", href: "/console/voice", perm: "platform.voice.manage" },
  ] },
  { key: "platform", label: "Platform", icon: "M12 3l8 3v6c0 4.5-3.4 8.2-8 9-4.6-.8-8-4.5-8-9V6z", bases: [], items: [
    { label: "Security alerts", href: "/console/security", perm: "platform.console" },
    { label: "System health", href: "/console/health", perm: "platform.console" },
    { label: "Staff & sign-out", href: "/console/staff", perm: "platform.console" },
    { label: "Audit log", href: "/console/audit", perm: "audit.read_all" },
  ] },
];

/** The console menu for this staff member: a staff role sees only the areas it can open (migration 0098). */
export function consoleMenu(actor: Actor, openAlerts = 0): MenuSection[] {
  const messaging: Page[] = MESSAGING_GROUPS.flatMap((g) => {
    const open = g.tabs.filter((t) => can(actor, t[3]));
    // The group opens on the first page this person may see, and lights up for every page in it.
    return open.length ? [{ label: g.label, href: open[0][1], exact: true, also: g.tabs.filter((t) => t[1] !== "/console/sms").map((t) => t[1]), perm: open[0][3] }] : [];
  });
  return SECTIONS.flatMap((s) => {
    const items = (s.key === "messaging" ? messaging : s.items).filter((i) => can(actor, i.perm))
      .map(({ perm, ...i }) => (void perm, i.href === "/console/security" && openAlerts > 0 ? { ...i, count: openAlerts, countLabel: "open" } : i));
    if (!items.length) return [];
    // An area with one page is that page: a heading over a single entry would only add a click.
    const single = s.items.length === 1;
    return [{ ...s, href: items[0].href, bases: single ? [...s.bases, items[0].href, ...(items[0].also ?? [])] : s.bases, items: single ? [] : items }];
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
