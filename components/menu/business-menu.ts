/**
 * The one menu of the business app. Every product has its own section with its own pages (owner, 22 Dec 2026:
 * "marketing should have its own, sales should have its own menu, messaging should have its own menu"), and the same
 * menu shows on every screen, so nobody has to go back to a dashboard to change product.
 *
 * What a person sees is their role, the business's products and the services the owner gave them, all through `can()`.
 * The menu only leaves out links that would be refused; each page still checks its own permission on the server.
 * A new product (the call center, for example) is one more section here.
 */
import { isOnly } from "@/modules/identity/entitlements";
import { can, type Actor, type Permission } from "@/modules/identity/permissions";
import type { MenuItem, MenuSection } from "./types";

/** Icons as drawn in the sales, marketing and SMS side bars. */
const IC = {
  grid: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-5-5",
  lists: "M4 6h16M4 12h16M4 18h10",
  cols: "M4 4h16v16H4zM9.5 4v16M14.5 4v16",
  cal: "M4 6h16v14H4zM4 10h16M8 3v4M16 3v4",
  radio: "M5 12a7 7 0 0 1 14 0M8.5 12a3.5 3.5 0 0 1 7 0M12 12h.01M3 19l3-3M21 19l-3-3",
  mail: "M3 6h18v12H3zM3 7l9 6 9-6",
  phone: "M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2zM15 3a6 6 0 0 1 6 6M15 7a2 2 0 0 1 2 2",
  meet: "M4 6h16v14H4zM4 10h16M8 3v4M16 3v4M9 15l2 2 4-4",
  seq: "M5 4h4v4H5zM15 10h4v4h-4zM5 16h4v4H5zM9 6h3a3 3 0 0 1 3 3v1M9 18h3a3 3 0 0 0 3-3v-1",
  spark: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z",
  flask: "M9 3h6M10 3v6l-5 9a2 2 0 0 0 2 3h10a2 2 0 0 0 2-3l-5-9V3",
  person: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0",
  horn: "M4 10v4h4l6 4V6L8 10zM18 9a4 4 0 0 1 0 6",
  ads: "M3 11l15-6v14L3 13zM7 13v5a2 2 0 0 0 4 0v-3",
  tick: "M5 12l4 4L19 6",
  chart: "M4 19h16M7 16V9M12 16V5M17 16v-4",
  book: "M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h11",
  bubble: "M4 5h16v11H9l-5 4zM8 10h8M8 13h5",
  send: "M4 12l16-8-6 16-2-7z",
  reports: "M5 19V9M10 19V5M15 19v-7M20 19v-4M3 19h18",
  money: "M12 3v18M7 7h7a3 3 0 010 6H9a3 3 0 000 6h8",
  contacts: "M5 4h12a2 2 0 012 2v12a2 2 0 01-2 2H5zM9 10a2 2 0 104 0 2 2 0 00-4 0M7.5 16a3.5 3.5 0 017 0M3 8h2M3 12h2M3 16h2",
  replies: "M4 4h16v12H5.2L4 17.2zM8 9h8",
  senders: "M4 6h16M4 12h10M4 18h7",
  code: "M8 8l-4 4 4 4M16 8l4 4-4 4M13 6l-2 12",
  wallet: "M4 7h14a2 2 0 012 2v9a2 2 0 01-2 2H4zM4 7V6a2 2 0 012-2h10M15 13.5h2",
  people: "M8 11a3 3 0 100-6 3 3 0 000 6zM16 11a3 3 0 100-6M2 20a6 6 0 0112 0M14 14.5a6 6 0 018 5.5",
  bell: "M6 16V11a6 6 0 0112 0v5l2 2H4zM10 20a2 2 0 004 0",
  help: "M12 21a9 9 0 100-18 9 9 0 000 18zM9.5 9.5a2.5 2.5 0 014.6 1.3c0 1.7-2.1 2-2.1 3.2M12 17h.01",
  voice: "M6 3h3l1.5 4.5-2 1.5a11 11 0 006.5 6.5l1.5-2L21 15v3a2 2 0 01-2 2A16 16 0 014 5a2 2 0 012-2z",
  bills: "M7 2h10v20H7zM10 18h4M4 8h3M4 12h3",
  ussd: "M8 2h8v20H8zM11 5h2M10 9h1M13 9h1M10 12h1M13 12h1M10 15h1M13 15h1",
  shield: "M12 3l8 3v6c0 4.5-3.4 8.2-8 9-4.6-.8-8-4.5-8-9V6zM9 12l2 2 4-4",
  building: "M4 20V6l8-3 8 3v14M9 20v-5h6v5",
};

/** What only some pages know, passed by the layout that already reads it. Left out, the entry simply has no number. */
export type MenuExtras = {
  /** New matches from saved searches (Sales). */
  newMatches?: number;
  /** Work waiting for this person's decision (Marketing). */
  waiting?: number;
  /** Unread messaging notices. */
  unread?: number;
  /** Messaging features the super admin switched off for this business (migration 0098). */
  smsOff?: readonly string[];
  /** Whether this business resells messaging: only then does its owner see Customers. */
  reseller?: boolean;
};

type Entry = MenuItem & { show?: boolean };
const shown = (items: Entry[]): MenuItem[] => items.filter((i) => i.show !== false).map(({ show, ...i }) => (void show, i));

/** The menu for this person: only the products and pages they can open, in the same order for everyone. */
export function businessMenu(actor: Actor, x: MenuExtras = {}): MenuSection[] {
  const may = (p: Permission) => can(actor, p, { tenantId: actor.tenantId });
  const owner = actor.role === "owner";
  // A Run-only business has no dashboard, team or activity pages of its own (Run stage 1).
  const runOnly = !!actor.products && isOnly(actor.products, "run");
  const off = x.smsOff ?? [];
  const research = may("research.workspace");
  const learning: Entry = { label: "Learning", href: "/marketing/learning", icon: IC.chart, group: "Results", show: may("marketing.insight") };
  const sections: (MenuSection & { show: boolean })[] = [
    { key: "home", label: "Dashboard", href: "/app", icon: IC.grid, show: owner && !runOnly, bases: ["/app"], items: [] },
    { key: "sales", label: "Sales", href: owner ? "/app/sales" : "/sales", icon: IC.cols, show: may("sales.workspace"), bases: ["/sales", "/app/sales"], items: shown([
      { label: "Team sales", href: "/app/sales", icon: IC.people, group: "Your team", show: owner },
      { label: "Sales setup", href: "/app/sales/setup", icon: IC.shield, group: "Your team", show: owner },
      { label: "Overview", href: "/sales", icon: IC.grid, exact: true, group: owner ? "Selling" : undefined },
      { label: "Pipeline", href: "/sales/pipeline", icon: IC.cols, also: ["/sales/leads"], group: "Selling" },
      { label: "Follow-ups", href: "/sales/pipeline?view=follow", icon: IC.cal, group: "Selling" },
      { label: "Inbox", href: "/sales/inbox", icon: IC.mail, group: "Selling" },
      { label: "Conversations", href: "/sales/conversations", icon: IC.phone, group: "Selling" },
      { label: "Meetings", href: "/sales/meetings", icon: IC.meet, group: "Selling" },
      { label: "Find prospects", href: "/sales/prospects", icon: IC.search, group: "Prospects", count: x.newMatches, countLabel: "new matches from saved searches" },
      { label: "Prospect lists", href: "/sales/lists", icon: IC.lists, also: ["/sales/import"], group: "Prospects" },
      { label: "Sequences", href: "/sales/sequences", icon: IC.seq, group: "Automation" },
      { label: "Autopilot", href: "/sales/autopilot", icon: IC.spark, group: "Automation" },
      { label: "Sales Floor", href: "/sales/floor", icon: IC.radio, group: "Automation" },
    ]) },
    { key: "marketing", label: "Marketing", href: "/marketing", icon: IC.horn, show: may("marketing.workspace"), bases: ["/marketing"], items: shown([
      { label: "Overview", href: "/marketing", icon: IC.grid, exact: true },
      { label: "Campaigns", href: "/marketing/campaigns", icon: IC.horn, group: "Campaigns" },
      { label: "Ads", href: "/marketing/ads", icon: IC.ads, group: "Campaigns", show: may("ads.report") },
      { label: "Approvals", href: "/marketing/approvals", icon: IC.tick, group: "Campaigns", count: x.waiting, countLabel: "waiting for your decision" },
      // Learning sits with Research; someone without Research still reaches it here.
      { ...learning, show: learning.show && !research },
      { label: "Playbooks", href: "/marketing/playbooks", icon: IC.book, group: "Results", show: may("playbooks.read") },
    ]) },
    { key: "research", label: "Research", href: owner ? "/app/research" : "/marketing/research", icon: IC.flask, show: research,
      bases: ["/app/research", "/marketing/research", "/marketing/consent"], items: shown([
        { label: "Research summary", href: "/app/research", icon: IC.grid, group: "Your team", show: may("research.owner_summary") },
        { label: "Research", href: "/marketing/research", icon: IC.search, group: "Tests" },
        { label: "Experiments", href: "/marketing/experiments", icon: IC.flask, group: "Tests" },
        { label: "Personas", href: "/marketing/personas", icon: IC.person, group: "Tests" },
        learning,
      ]) },
    { key: "messaging", label: "Messaging", href: "/sms", icon: IC.bubble, show: may("sms.send"), bases: ["/sms"], items: shown([
      { label: "Overview", href: "/sms", icon: IC.grid, exact: true },
      { label: "Send SMS", href: "/sms/send", icon: IC.send, group: "SMS" },
      { label: "Campaigns", href: "/sms/campaigns", icon: IC.bubble, group: "SMS" },
      { label: "Inbox", href: "/sms/replies", icon: IC.replies, group: "SMS" },
      { label: "Sender IDs", href: "/sms/senders", icon: IC.senders, group: "SMS" },
      { label: "Voice SMS", href: "/sms/voice", icon: IC.voice, group: "Voice, email & USSD" },
      { label: "Email newsletters", href: "/sms/email", icon: IC.mail, group: "Voice, email & USSD" },
      // USSD menus: the owner and marketing leads, like the webhook.
      { label: "USSD menus", href: "/sms/ussd", icon: IC.ussd, group: "Voice, email & USSD", show: may("sms.manage") && !off.includes("ussd") },
      { label: "Address book", href: "/sms/contacts", icon: IC.contacts, group: "People & results", show: !off.includes("address_book") },
      { label: "Reports", href: "/sms/reports", icon: IC.reports, group: "People & results" },
      { label: "Notices", href: "/sms/notices", icon: IC.bell, group: "People & results", count: x.unread, countLabel: "unread" },
      { label: "Wallet", href: "/sms/wallet", icon: IC.wallet, group: "Money" },
      { label: "Allowances", href: "/sms/allowances", icon: IC.money, group: "Money", show: may("sms.allocate") },
      { label: "Customers", href: "/sms/customers", icon: IC.people, group: "Money", show: owner && !!x.reseller },
      // Airtime and bills spend the business's money outside SMS, so the owner only (S-315).
      { label: "Airtime & bills", href: "/sms/bills", icon: IC.bills, group: "Money", show: owner && !off.includes("bills") },
      { label: "Developers", href: "/sms/developers", icon: IC.code, group: "Setup & help" },
      { label: "Account", href: "/sms/account", icon: IC.shield, group: "Setup & help", show: owner },
      { label: "Support", href: "/sms/support", icon: IC.help, group: "Setup & help" },
    ]) },
    { key: "agents", label: "AI agents", href: "/app/today", icon: IC.spark, show: may("run.workspace"), bases: [], items: [
      { label: "Today", href: "/app/today" }, { label: "Results", href: "/app/results" }, { label: "Agents", href: "/app/agents" },
      { label: "Approvals", href: "/app/approvals" }, { label: "Specialist", href: "/app/specialist" },
    ] },
    { key: "business", label: "Business", href: runOnly ? "/app/settings" : "/app/team", icon: IC.building, show: owner, bases: [], items: shown([
      { label: "Team", href: "/app/team", show: !runOnly }, { label: "Billing", href: "/app/billing" },
      { label: "Settings", href: "/app/settings" }, { label: "Activity", href: "/app/activity", show: !runOnly },
    ]) },
  ];
  return sections.filter((s) => s.show).map(({ show, ...s }) => (void show, s));
}
