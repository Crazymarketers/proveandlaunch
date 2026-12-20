/**
 * The marketing workspace menu, in order. Each page lives at /marketing/<key> and checks its own permission on the
 * server; the menu only shows what the role allows. Other threads' pages (research, experiments, personas, learning)
 * plug in here by key. Items carry a group heading so the menu reads as three short lists, not one long one (owner,
 * 14 Dec 2026: "Should some of the 10 Marketing menu items be grouped? - Yes").
 */
import type { Permission } from "@/modules/identity/permissions";

/** Key of one marketing menu item; its page lives at /marketing/<key>. */
export type NavKey = "research" | "experiments" | "personas" | "campaigns" | "sms" | "ads" | "approvals" | "learning" | "playbooks";
/** One marketing sidebar item and the permission it needs. */
export type NavItem = { key: NavKey; label: string; href: string; perm: Permission; icon: string; group: string };

/**
 * The marketing sidebar, in order, grouped Research / Campaigns / Results. SMS is its own area at /sms (owner, 14 Dec
 * 2026: "let it be separate"); the item here is only a way across for marketing people, shown when the business has the
 * SMS add-on (the layout checks that on the server). Items are shown only when the server says the person has the
 * permission.
 */
export const MARKETING_NAV: readonly NavItem[] = [
  { key: "research", label: "Research", href: "/marketing/research", perm: "research.workspace", icon: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-5-5", group: "Research" },
  { key: "experiments", label: "Experiments", href: "/marketing/experiments", perm: "research.workspace", icon: "M9 3h6M10 3v6l-5 9a2 2 0 0 0 2 3h10a2 2 0 0 0 2-3l-5-9V3", group: "Research" },
  { key: "personas", label: "Personas", href: "/marketing/personas", perm: "research.workspace", icon: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0", group: "Research" },
  { key: "campaigns", label: "Campaigns", href: "/marketing/campaigns", perm: "marketing.workspace", icon: "M4 10v4h4l6 4V6L8 10zM18 9a4 4 0 0 1 0 6", group: "Campaigns" },
  { key: "ads", label: "Ads", href: "/marketing/ads", perm: "ads.report", icon: "M3 11l15-6v14L3 13zM7 13v5a2 2 0 0 0 4 0v-3", group: "Campaigns" },
  { key: "approvals", label: "Approvals", href: "/marketing/approvals", perm: "marketing.workspace", icon: "M5 12l4 4L19 6", group: "Campaigns" },
  { key: "sms", label: "SMS", href: "/sms", perm: "sms.send", icon: "M4 5h16v11H9l-5 4zM8 10h8M8 13h5", group: "Campaigns" },
  { key: "learning", label: "Learning", href: "/marketing/learning", perm: "marketing.insight", icon: "M4 19h16M7 16V9M12 16V5M17 16v-4", group: "Results" },
  { key: "playbooks", label: "Playbooks", href: "/marketing/playbooks", perm: "playbooks.read", icon: "M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h11", group: "Results" },
];
