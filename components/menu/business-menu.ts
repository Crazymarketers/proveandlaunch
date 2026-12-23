/**
 * The one menu of the business app: five products, then the business itself (owner, 22 Dec 2026, decision 0006).
 * Prove (research), Launch (sales and marketing), Run (AI agents), Messaging and Voice (call center). Each product
 * unfolds to what it can do, and the same menu shows on every screen.
 *
 * What a person sees is their role, the business's products and the services the owner gave them, all through `can()`.
 * The menu only leaves out links that would be refused; each page still checks its own permission on the server.
 * What a product can't do yet is listed for the owner only, marked Soon and without a link. When it is built, move it
 * from `soon` to `items` under the same key.
 */
import { isOnly } from "@/platform/identity/entitlements";
import { can, type Actor, type Permission } from "@/platform/identity/permissions";
import { inEachJob } from "@/platform/identity/jobs";
import { partLinkAllowed, partOn, type PartKey } from "@/platform/identity/parts";
import type { MenuItem, MenuSection, SoonItem } from "./types";

/** One icon per product, as drawn in the original side bars. */
const IC = {
  grid: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
  flask: "M9 3h6M10 3v6l-5 9a2 2 0 0 0 2 3h10a2 2 0 0 0 2-3l-5-9V3",
  horn: "M4 10v4h4l6 4V6L8 10zM18 9a4 4 0 0 1 0 6",
  spark: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z",
  bubble: "M4 5h16v11H9l-5 4zM8 10h8M8 13h5",
  phone: "M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2zM15 3a6 6 0 0 1 6 6M15 7a2 2 0 0 1 2 2",
  building: "M4 20V6l8-3 8 3v14M9 20v-5h6v5",
};

/** What only some pages know, passed by the layout that already reads it. Left out, the entry simply has no number. */
export type MenuExtras = {
  /** New matches from saved searches (Launch). */
  newMatches?: number;
  /** Work waiting for this person's decision (Launch, marketing). */
  waiting?: number;
  /** Unread messaging notices. */
  unread?: number;
  /** Messaging features the super admin switched off for this business (migration 0098). */
  smsOff?: readonly string[];
  /** Whether this business resells messaging: only then does its owner see Customers. */
  reseller?: boolean;
  /** The app carries the business's or a reseller's own brand, so our product names (Prove, Launch, Run) stay out of it. */
  branded?: boolean;
};

type Entry = MenuItem & { show?: boolean };
const shown = (items: Entry[]): MenuItem[] => items.filter((i) => i.show !== false).map(({ show, ...i }) => (void show, i));

/** The industry agents, named as the super admin's list starts out (agents.names, migration 0069). None can be hired yet. */
const AGENTS: SoonItem[] = [
  ["dental", "Lawrence · Dental"], ["home_services", "Mason · Home services"], ["property", "Olivia · Property"], ["ecommerce", "Ava · E-commerce"],
  ["legal", "Grace · Legal"], ["medical", "Nora · Medical"], ["hiring", "Hiring pack"],
].map(([k, label]) => ({ key: `run.agent.${k}`, label, group: "Agents to hire" }));

/** The call center (blueprint v2, steps 5 to 9). Only the carrier network under it is built, in the console. */
const CALL_CENTER: SoonItem[] = [
  ["numbers", "Numbers"], ["phone_menus", "Phone menus"], ["queues", "Queues"], ["desk", "Agent desk"], ["dialer", "Dialer"], ["wallboard", "Wallboard"], ["records", "Call records"],
].map(([k, label]) => ({ key: `voice.${k}`, label }));

/** The menu for this person: only the products and pages they can open, in the same order for everyone. */
export function businessMenu(me: Actor, x: MenuExtras = {}): MenuSection[] {
  // Parts not released yet are drawn greyed for an owner, so the menu is first built as if they were on, and
  // `coming()` below turns them into "Soon" lines. Staff never see what is coming (owner, 22 Dec 2026).
  const soon = me.role === "owner" ? me.partsSoon ?? [] : [];
  const actor: Actor = soon.length ? { ...me, partsOff: me.partsOff?.filter((k) => !soon.includes(k)) } : me;
  // Someone with several jobs sees the entries of all of them; each page then acts in the job it belongs to.
  const jobs = inEachJob(actor);
  const may = (p: Permission) => jobs.some((a) => can(a, p, { tenantId: a.tenantId }));
  const owner = actor.role === "owner";
  // A Run-only business has no dashboard, team or activity pages of its own (Run stage 1).
  const runOnly = !!actor.products && isOnly(actor.products, "run");
  // The database's list also counts what isn't released; those are drawn as Soon instead of left out.
  const smsOff = (feature: string, part: PartKey) => !!x.smsOff?.includes(feature) && partOn(soon, part);
  const research = may("research.workspace"), selling = may("sales.workspace"), marketing = may("marketing.workspace");
  // Marketing belongs with sales, but it comes with the Prove switch (entitlements.ts). A business that never bought
  // Launch gets it under Prove, so the menu doesn't name a product it doesn't have.
  // The same when Marketing itself is switched off: what is left of it is approving research.
  const inLaunch = marketing && partOn(actor.partsOff, "launch.marketing") && (selling || !actor.products || actor.products.launch);

  const learning: Entry = { key: "prove.learning", label: "Learning", href: "/marketing/learning", show: may("marketing.insight") };
  const campaigns = (group?: string): Entry[] => [
    { key: "launch.marketing", label: "Marketing overview", href: "/marketing", exact: true, group },
    { key: "launch.campaigns", label: "Campaigns", href: "/marketing/campaigns", group },
    { key: "launch.ads", label: "Ads", href: "/marketing/ads", group, show: may("ads.report") },
    { key: "launch.approvals", label: "Approvals", href: "/marketing/approvals", group, count: x.waiting, countLabel: "waiting for your decision" },
    // Learning sits with Prove; someone without Prove's research still reaches it here.
    { ...learning, group, show: learning.show && !research },
    { key: "launch.playbooks", label: "Playbooks", href: "/marketing/playbooks", group, show: may("playbooks.read") },
  ];
  const test = (kind: string, label: string): Entry => ({ key: `prove.test.${kind}`, label, href: `/marketing/research/new?model=${kind}`, group: "Start a test", show: research });

  const prove = shown([
    { key: "prove.summary", label: "Research summary", href: "/app/research", show: may("research.owner_summary") },
    { key: "prove.research", label: "Research", href: "/marketing/research", show: research },
    test("idea", "Test an idea"), test("ad", "Test an ad"), test("reaction", "Test a reaction"), test("market", "Test a market"),
    { key: "prove.experiments", label: "Experiments", href: "/marketing/experiments", show: research },
    { key: "prove.compare", label: "Compare results", href: "/marketing/experiments/compare", show: research },
    { key: "prove.personas", label: "Personas", href: "/marketing/personas", show: research },
    { ...learning, show: learning.show && research },
    ...(marketing && !inLaunch ? campaigns("Marketing") : []),
  ]);
  const launch = shown([
    ...(selling ? [
      { key: "launch.find", label: "Find prospects", href: "/sales/prospects", group: "Prospects", count: x.newMatches, countLabel: "new matches from saved searches" },
      { key: "launch.lists", label: "Prospect lists", href: "/sales/lists", also: ["/sales/import"], group: "Prospects" },
      { key: "launch.sales", label: "Overview", href: "/sales", exact: true, group: "Sales" },
      { key: "launch.pipeline", label: "Pipeline", href: "/sales/pipeline", also: ["/sales/leads"], group: "Sales" },
      { key: "launch.followups", label: "Follow-ups", href: "/sales/pipeline?view=follow", group: "Sales" },
      { key: "launch.autopilot", label: "Autopilot", href: "/sales/autopilot", group: "Sales" },   // email and text follow-ups (owner, 22 Dec 2026)
      { key: "launch.inbox", label: "Inbox", href: "/sales/inbox", group: "Sales" },
      { key: "launch.conversations", label: "Conversations", href: "/sales/conversations", group: "Sales" },
      { key: "launch.meetings", label: "Meetings", href: "/sales/meetings", group: "Sales" },
      { key: "launch.sequences", label: "Sequences", href: "/sales/sequences", group: "Automation" },
      { key: "launch.floor", label: "Sales Floor", href: "/sales/floor", group: "Automation" },
    ] : []),
    // Beside sales, marketing is one fold. For someone without sales it is all of Launch, so it needs no heading.
    ...(inLaunch ? campaigns(selling ? "Marketing" : undefined) : []),
    { key: "launch.team", label: "Team sales", href: "/app/sales", group: "Sales team", show: owner && selling },
    { key: "launch.setup", label: "Sales setup", href: "/app/sales/setup", group: "Sales team", show: owner && selling },
  ]);

  const products = owner ? "Products" : undefined;
  const sections: (MenuSection & { show: boolean })[] = [
    { key: "home", label: "Dashboard", href: "/app", icon: IC.grid, show: owner && !runOnly, bases: ["/app"], items: [] },
    { key: "prove", label: "Prove", sub: "Research", href: owner && research ? "/app/research" : prove[0]?.href, icon: IC.flask, show: prove.length > 0, heading: products,
      bases: ["/app/research", "/marketing/research", "/marketing/consent", ...(marketing && !inLaunch ? ["/marketing"] : [])], items: prove },
    // Opens on the team's sales for an owner and on the overview for a rep, as before; the folds list prospects first.
    { key: "launch", label: "Launch", sub: selling ? (inLaunch ? "Sales and marketing" : "Sales") : "Marketing", href: selling ? (owner ? "/app/sales" : "/sales") : "/marketing", icon: IC.horn,
      show: launch.length > 0, heading: products, bases: ["/sales", "/app/sales", ...(inLaunch ? ["/marketing"] : [])], items: launch },
    { key: "run", label: "Run", sub: "AI agents", href: "/app/today", icon: IC.spark, show: may("run.workspace"), heading: products, bases: [], items: [
      { key: "run.today", label: "Today", href: "/app/today" }, { key: "run.results", label: "Results", href: "/app/results" }, { key: "run.agents", label: "Agents", href: "/app/agents" },
      { key: "run.approvals", label: "Agent approvals", href: "/app/approvals" }, { key: "run.specialist", label: "Specialist", href: "/app/specialist" },
    ], soon: owner ? AGENTS : [] },
    { key: "messaging", label: "Messaging", sub: "SMS, voice SMS, email", href: "/sms", icon: IC.bubble, show: may("sms.send"), heading: products, bases: ["/sms"], items: shown([
      { key: "messaging.overview", label: "Messaging overview", href: "/sms", exact: true },
      { key: "messaging.send", label: "Send SMS", href: "/sms/send", group: "SMS" },
      { key: "messaging.campaigns", label: "SMS campaigns", href: "/sms/campaigns", group: "SMS" },
      { key: "messaging.inbox", label: "SMS inbox", href: "/sms/replies", group: "SMS" },
      { key: "messaging.senders", label: "Sender IDs", href: "/sms/senders", group: "SMS" },
      { key: "messaging.voice", label: "Voice SMS", href: "/sms/voice" },
      { key: "messaging.email", label: "Email newsletters", href: "/sms/email" },
      // USSD menus: the owner and marketing leads, like the webhook.
      { key: "messaging.ussd", label: "USSD menus", href: "/sms/ussd", show: may("sms.manage") && !smsOff("ussd", "messaging.ussd") },
      { key: "messaging.contacts", label: "Address book", href: "/sms/contacts", show: !smsOff("address_book", "messaging.contacts") },
      { key: "messaging.reports", label: "Reports", href: "/sms/reports" },
      { key: "messaging.wallet", label: "Wallet", href: "/sms/wallet", group: "Credits" },
      { key: "messaging.allowances", label: "Allowances", href: "/sms/allowances", group: "Credits", show: may("sms.allocate") },
      { key: "messaging.customers", label: "Customers", href: "/sms/customers", group: "Credits", show: owner && !!x.reseller },
      // Airtime and bills spend the business's money outside SMS, so the owner only (S-315).
      { key: "messaging.bills", label: "Airtime & bills", href: "/sms/bills", group: "Credits", show: owner && !smsOff("bills", "messaging.bills") },
      { key: "messaging.notices", label: "Notices", href: "/sms/notices", group: "Setup & help", count: x.unread, countLabel: "unread" },
      { key: "messaging.developers", label: "Developers", href: "/sms/developers", group: "Setup & help" },
      { key: "messaging.account", label: "Account", href: "/sms/account", group: "Setup & help", show: owner },
      { key: "messaging.support", label: "Support", href: "/sms/support", group: "Setup & help" },
    ]) },
    { key: "voice", label: "Voice", sub: "Call center", icon: IC.phone, show: owner, heading: products, bases: [], items: [], soon: CALL_CENTER },
    { key: "business", label: "Business", href: runOnly ? "/app/settings" : "/app/team", icon: IC.building, show: owner, heading: "Your business", bases: [], items: shown([
      { key: "business.team", label: "Team", href: "/app/team", show: !runOnly }, { key: "business.billing", label: "Billing", href: "/app/billing" },
      { key: "business.settings", label: "Settings", href: "/app/settings" }, { key: "business.activity", label: "Activity", href: "/app/activity", show: !runOnly },
    ]) },
  ];
  // Prove, Launch and Run are our brand: in a white-label app the plain words are the names.
  const plain = (s: MenuSection): MenuSection => (x.branded && s.sub && s.key !== "messaging" ? { ...s, label: s.sub, sub: undefined } : s);
  /** Leaves out what is switched off, turns what isn't released into Soon lines, and points the heading at what is left. */
  const coming = (s: MenuSection): MenuSection => {
    const on = s.items.filter((i) => partLinkAllowed(actor.partsOff, i.href));
    const items = on.filter((i) => partLinkAllowed(soon, i.href));
    const later = on.filter((i) => !items.includes(i)).map(({ key, label, group }): SoonItem => ({ key, label, ...(group ? { group } : {}) }));
    // Without a list (people built by hand in tests, pages before migration 0125) everything unbuilt counts as coming.
    const unbuilt = (s.soon ?? []).filter((i) => !me.partsSoon || !partOn(soon, i.key as PartKey));
    const home = s.href && partLinkAllowed(actor.partsOff, s.href) && partLinkAllowed(soon, s.href) ? s.href : items[0]?.href;
    return { ...s, items, href: home, ...(later.length || s.soon ? { soon: [...later, ...unbuilt] } : {}) };
  };
  return sections.filter((s) => s.show).map(({ show, ...s }) => (void show, s))
    // The dashboard and Business belong to no part.
    .map((s) => (s.key === "home" || s.key === "business" ? s : coming(s)))
    .filter((s) => s.key === "home" || s.items.length > 0 || !!s.soon?.length).map(plain);
}
