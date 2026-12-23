/**
 * Parts: every piece of the platform that can be switched on or off, and the rules for who passes what down.
 *
 * Asked for on 22 Dec 2026: "super admin can turn on or off what the reseller can see, reseller can turn on or off what
 * the companies can see, the company can turn on or off what the users can see ... this way we can release product as
 * it's complete". So four switches stand in a line, and each can only take away from the one above it:
 *
 * 1. Release (super admin, for everyone): on, soon or off. A part that isn't finished stays on "soon": owners see it
 *    greyed out, nobody can open it, until the super admin releases it.
 * 2. One business (super admin): what one reseller or one company doesn't get.
 * 3. A reseller's customers (the reseller's owner): off for all of them, or for one.
 * 4. One person (the company's owner, Team → person).
 *
 * A company without a reseller simply has no third switch. The lists are added up in the database
 * (identity.parts_off_for, migration 0125) and travel with every request on the actor (`Actor.partsOff`), so a change
 * applies on the next click. Every check is on the server: `can()` refuses permissions, the request guard refuses pages,
 * `partRefusal()` refuses the actions behind them, and the messaging functions in the database refuse the gateway.
 *
 * This sits on top of products (./entitlements, what a business pays for), roles (./permissions) and services
 * (./services), and never widens any of them; giving someone another job is ./jobs. Billing, settings, team, activity and support belong to no part, so nobody
 * can be switched out of paying, asking for help or managing their people.
 *
 * Browser-safe: the switch screens use the same list. Reading and saving the switches is in ./part-switches.
 */

import type { Permission } from "./permissions";
import type { Service } from "./services";

/** One entry of the catalogue. */
export type PartInfo = {
  /** The name on the switch: the same words as the menu. */
  label: string;
  /** One line on what goes when it is off, beyond the page itself. */
  blurb: string;
  /**
   * Whether it works in this version of the app. A part that isn't built can't be released, so nobody is ever sent to a
   * page that doesn't exist. Turning this to true does not release it: the super admin still does (migration 0125).
   */
  built: boolean;
  /** The service it belongs to on Team → person, and the permission a person needs to use it at all. Left out: not switched per person. */
  person?: { service: Service; perm: Permission };
};

const P = (label: string, blurb: string, person?: PartInfo["person"]): PartInfo => ({ label, blurb, built: true, ...(person ? { person } : {}) });
const SOON = (label: string, blurb: string): PartInfo => ({ label, blurb, built: false });
const research = { service: "research", perm: "research.workspace" } as const;
const selling = { service: "sales", perm: "sales.workspace" } as const;
const marketing = { service: "marketing", perm: "marketing.workspace" } as const;
const sending = { service: "sms", perm: "sms.send" } as const;

/**
 * Every part, products first and each product's parts after it, in the order of the menu. Unbuilt ones use the menu's own keys. A key is its place in the
 * tree: switching off "launch.sales" also switches off "launch.sales.inbox". Keys are stored in the database and in
 * audit entries, so they are never renamed; add a new one instead.
 *
 * Adding a part: add it here (with `built: false` until it works) and add its "soon" row to
 * identity.part_releases in the same migration. platform/tests/identity/parts.test.ts fails if the row is missing.
 */
export const PARTS = {
  "prove": P("Prove", "Research on simulated buyers. Finished results stay stored."),
  "prove.idea": P("Test an idea", "New idea tests. Finished ones stay readable.", research),
  "prove.ad": P("Test an ad", "New ad tests. Finished ones stay readable.", research),
  "prove.reaction": P("Test a reaction", "New reaction tests. Finished ones stay readable.", research),
  "prove.market": P("Test a market", "New market tests. Finished ones stay readable.", research),
  "prove.compare": P("Compare results", "Putting experiments side by side.", research),
  "prove.personas": P("Personas", "The library of simulated buyers.", research),
  "prove.learning": P("Learning", "Predictions against what really happened.", research),

  "launch": P("Launch", "Sales and marketing."),
  "launch.sales": P("Sales", "The whole sales app, team sales and sales setup."),
  "launch.sales.prospects": P("Find prospects", "Company and people search; saved searches stop. Getting details for people already saved still works.", selling),
  "launch.sales.lists": P("Prospect lists", "Lists and importing leads.", selling),
  "launch.sales.inbox": P("Inbox", "Reading replies in the app. Emailing a lead still works.", selling),
  "launch.sales.conversations": P("Conversations", "Call and text history with recordings.", selling),
  "launch.sales.meetings": P("Meetings", "Booking, moving and logging meetings.", selling),
  "launch.sales.sequences": P("Sequences", "Starting and editing email sequences. Running ones can still be paused or removed.", selling),
  "launch.sales.autopilot": P("Autopilot", "Drafts and follow-ups by AI, including the ones already running.", selling),
  "launch.sales.floor": P("Sales Floor", "The call queue with the dialer and help beside it. Leads stay in the pipeline.", selling),
  "launch.sales.calls": P("Calls", "Placing phone calls from the app."),
  "launch.sales.texts": P("Texts to leads", "Texting a lead from the sales app."),
  "launch.marketing": P("Marketing", "Campaigns, ads and playbooks."),
  "launch.marketing.campaigns": P("Campaigns", "Marketing campaigns and drafts.", marketing),
  "launch.marketing.ads": P("Ads", "Launching ads and reporting their results.", { service: "marketing", perm: "ads.report" }),
  "launch.marketing.playbooks": P("Playbooks", "The playbook library. Sales still reads approved ones on a lead.", marketing),

  "run": P("Run", "AI agents: Today, agents and approvals."),
  "run.results": P("Results", "What agents brought in."),
  "run.specialist": P("Specialist", "The named person who looks after the agents."),
  "run.agent": SOON("Agents to hire", "The industry agents, by name."),
  "run.agent.dental": SOON("Lawrence · Dental", "The dental agent."),
  "run.agent.home_services": SOON("Mason · Home services", "The home services agent."),
  "run.agent.property": SOON("Olivia · Property", "The property agent."),
  "run.agent.ecommerce": SOON("Ava · E-commerce", "The online shop agent."),
  "run.agent.legal": SOON("Grace · Legal", "The legal agent."),
  "run.agent.medical": SOON("Nora · Medical", "The medical agent."),
  "run.agent.hiring": SOON("Hiring pack", "Agents that help hire people."),

  "messaging": P("Messaging", "All sending, on the site and through the API. Wallet and support stay open."),
  "messaging.inbox": P("SMS inbox", "Reading replies.", sending),
  "messaging.senders": P("Sender IDs", "Asking for sender names. Approved ones keep working.", sending),
  "messaging.voice": P("Voice SMS", "Voice messages. Calls in progress stop at once.", sending),
  "messaging.email": P("Email newsletters", "Newsletters. Sending stops at once.", sending),
  "messaging.ussd": P("USSD menus", "Dial menus. Dials stop at once.", { service: "sms", perm: "sms.manage" }),
  "messaging.contacts": P("Address book", "Contact groups. Nothing in them is deleted.", sending),
  "messaging.reports": P("Reports", "Delivery reports, downloads and scheduled reports.", sending),
  "messaging.developers": P("Developers", "The API, SMPP and webhooks. Systems already connected stop at once.", sending),
  "messaging.bills": P("Airtime & bills", "Buying airtime and paying bills."),

  "voice": SOON("Voice", "The call center."),
  "voice.numbers": SOON("Numbers", "Phone numbers for the call center."),
  "voice.phone_menus": SOON("Phone menus", "Press 1 for sales, and so on."),
  "voice.queues": SOON("Queues", "Callers waiting for a person."),
  "voice.desk": SOON("Agent desk", "Where a person answers."),
  "voice.dialer": SOON("Dialer", "Calling a list."),
  "voice.wallboard": SOON("Wallboard", "Live numbers for the team."),
  "voice.records": SOON("Call records", "Every call and its recording."),
} as const satisfies Record<string, PartInfo>;

/** The key of one part, like `launch.sales.inbox`. */
export type PartKey = keyof typeof PARTS;
/** Every key, in screen order. */
export const PART_KEYS = Object.keys(PARTS) as PartKey[];
/** The five products, in screen order. */
export const PART_PRODUCTS = PART_KEYS.filter((k) => !k.includes("."));
/** One part's entry, typed the same for every part. */
export const partInfo = (k: PartKey): PartInfo => PARTS[k];
/** Whether a string names a part (input from a form or a database row). */
export const isPart = (k: unknown): k is PartKey => typeof k === "string" && Object.hasOwn(PARTS, k);
/** The part one step up, or null for a product. */
export const partParent = (k: PartKey): PartKey | null => (k.includes(".") ? (k.slice(0, k.lastIndexOf(".")) as PartKey) : null);
/** The name with its place, for messages and the audit log: "Launch · Sales · Inbox". */
export function partPath(k: PartKey): string {
  const up = partParent(k);
  return (up ? partPath(up) + " · " : "") + PARTS[k].label;
}

/** Keys that are switched off. Undefined belongs to trusted internal callers (see Actor), like the product switches. */
export type PartsOff = readonly string[] | null | undefined;

/** Whether a part is on: neither it nor anything above it in the tree is in the list. */
export function partOn(off: PartsOff, key: PartKey): boolean {
  if (!off?.length) return true;
  return !off.some((o) => key === o || key.startsWith(o + "."));
}
const anyOn = (off: PartsOff, need: readonly PartKey[] | null) => !need || need.some((k) => partOn(off, k));

/** Reads a stored list. Nulls and anything that isn't text are dropped; unknown keys are kept (they switch off nothing). */
export const readPartsOff = (raw: unknown): string[] => (Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : []);

const PROVE: readonly PartKey[] = ["prove"], SALES: readonly PartKey[] = ["launch.sales"], RUN: readonly PartKey[] = ["run"], ADS: readonly PartKey[] = ["launch.marketing.ads"];
/**
 * Work that both Prove and Marketing send through: approvals, the monthly budget and ad copy. Either one keeps it open,
 * so switching Marketing off never leaves a research round with nobody able to approve it.
 */
const SHARED: readonly PartKey[] = ["prove", "launch.marketing"];

/**
 * Which part a permission belongs to: any one is enough, null means no part. Typed over every permission, so a new one
 * can't be added without deciding.
 */
export const PERMISSION_PARTS: Record<Permission, readonly PartKey[] | null> = {
  "platform.console": null, "business.manage_all": null, "integrations.manage": null, "plans.manage": null, "audit.read_all": null,
  "privacy.manage": null, "platform.research": null, "platform.agents": null, "platform.sms.manage": null, "platform.staff.manage": null,
  "platform.security": null, "platform.voice.manage": null,
  "business.read_own": null, "business.settings": null, "billing.manage": null, "team.manage": null, "audit.read_own": null,
  "integrations.connect": null, "payments.manage": null,
  "sales.workspace": SALES, "sales.team": SALES, "payments.invoice": SALES, "calls.make": ["launch.sales.calls"], "texting.send": ["launch.sales.texts"],
  // Filling in the carrier form takes weeks to approve, so it stays open while texts to leads are off.
  "texting.manage": null,
  "hiring.manage": RUN, "hiring.review": RUN, "run.workspace": RUN, "run.manage": RUN, "run.approve": RUN,
  "research.workspace": PROVE, "research.approve": PROVE, "research.results.view": PROVE, "research.outcome.run": PROVE,
  "research.outcome.approve_round": PROVE, "research.chat": PROVE, "research.rerun.ask": PROVE, "research.rerun.start": PROVE,
  "research.owner_summary": PROVE, "learning.record_signal": ["prove.learning"],
  "marketing.workspace": SHARED, "marketing.submit": SHARED, "marketing.approve": SHARED, "marketing.budget.read": SHARED,
  "marketing.budget.set": SHARED, "marketing.insight": SHARED, "research.ad_copy.approve": SHARED,
  "ads.launch": ADS, "ads.report": ADS,
  // The library belongs to Marketing; a rep reads the approved ones inside the sales app.
  "playbooks.read": ["launch.marketing.playbooks", "launch.sales"],
  // The /sms pages for wallet, allowances and support use these too and must stay open, so sending is refused by its
  // pages and actions (PART_ROUTES, app/sms/actions.ts) and by messaging.feature_on in the database instead.
  "sms.send": null, "sms.manage": null, "sms.allocate": null,
};

/** Whether the switches allow a permission. */
export const partAllows = (off: PartsOff, perm: Permission): boolean => anyOn(off, PERMISSION_PARTS[perm]);

/**
 * Pages and the parts they belong to (any one is enough). The first match wins, so specific pages come first; `null`
 * keeps a page open whatever is off. Product rules already refuse unknown paths (ROUTE_RULES in ./entitlements).
 */
export const PART_ROUTES: readonly (readonly [RegExp, readonly PartKey[] | null])[] = [
  [/^\/sales\/prospects(\/|$)/, ["launch.sales.prospects"]],
  [/^\/sales\/(lists|import)(\/|$)/, ["launch.sales.lists"]],
  [/^\/sales\/inbox(\/|$)/, ["launch.sales.inbox"]],
  [/^\/sales\/conversations(\/|$)/, ["launch.sales.conversations"]],
  [/^\/sales\/meetings(\/|$)/, ["launch.sales.meetings"]],
  [/^\/sales\/sequences(\/|$)/, ["launch.sales.sequences"]],
  [/^\/sales\/autopilot(\/|$)/, ["launch.sales.autopilot"]],
  [/^\/sales\/floor(\/|$)/, ["launch.sales.floor"]],
  [/^\/(sales|app\/sales|api\/calls)(\/|$)/, SALES],
  [/^\/marketing\/account(\/|$)/, null],
  [/^\/marketing\/experiments\/compare(\/|$)/, ["prove.compare"]],
  [/^\/marketing\/personas(\/|$)/, ["prove.personas"]],
  [/^\/marketing\/learning(\/|$)/, ["prove.learning"]],
  [/^\/marketing\/(research|experiments|consent)(\/|$)/, PROVE],
  [/^\/(app|api)\/research(\/|$)/, PROVE],
  [/^\/marketing\/campaigns(\/|$)/, ["launch.marketing.campaigns"]],
  [/^\/marketing\/ads(\/|$)/, ["launch.marketing.ads"]],
  [/^\/marketing\/playbooks(\/|$)/, ["launch.marketing.playbooks"]],
  [/^\/marketing(\/|$)/, SHARED],
  [/^\/app\/results(\/|$)/, ["run.results"]],
  [/^\/app\/specialist(\/|$)/, ["run.specialist"]],
  [/^\/app\/(today|agents|approvals)(\/|$)/, RUN],
  // Money, help, and what a reseller needs to look after its customers stay open.
  [/^\/sms\/(wallet|allowances|account|support|notices|customers)(\/|$)/, null],
  [/^\/sms\/replies(\/|$)/, ["messaging.inbox"]],
  [/^\/sms\/senders(\/|$)/, ["messaging.senders"]],
  [/^\/sms\/voice(\/|$)/, ["messaging.voice"]],
  [/^\/sms\/email(\/|$)/, ["messaging.email"]],
  [/^\/sms\/ussd(\/|$)/, ["messaging.ussd"]],
  [/^\/sms\/contacts(\/|$)/, ["messaging.contacts"]],
  [/^\/sms\/reports(\/|$)/, ["messaging.reports"]],
  [/^\/sms\/developers(\/|$)/, ["messaging.developers"]],
  [/^\/sms\/bills(\/|$)/, ["messaging.bills"]],
  [/^\/sms\/(send|campaigns)(\/|$)/, ["messaging"]],
];

/** The parts a path belongs to, or null when it belongs to none. */
export function pathParts(path: string): readonly PartKey[] | null {
  const clean = path.split(/[?#]/)[0] || "/";
  for (const [re, need] of PART_ROUTES) if (re.test(clean)) return need;
  return null;
}
/** Whether the switches allow opening a path. */
export const partPathAllowed = (off: PartsOff, path: string): boolean => anyOn(off, pathParts(path));

/**
 * Whether a menu link belongs to something that is on. Stricter than the page itself in two places: each kind of test
 * has its own switch but one page, and Marketing's overview stays reachable for approvals while its menu entry goes.
 */
export function partLinkAllowed(off: PartsOff, href: string): boolean {
  const kind = /[?&]model=(idea|ad|reaction|market)\b/.exec(href)?.[1];
  if (kind && !partOn(off, `prove.${kind}` as PartKey)) return false;
  return partPathAllowed(off, href) && (href !== "/marketing" || partOn(off, "launch.marketing"));
}

/**
 * What an action answers when its part is off: a page left open in a browser can still press the button, and a server
 * action can be called from any address, so the page check alone isn't enough. Null when the part is on. Says who can
 * change it, never blames the person.
 */
export function partRefusal(actor: { partsOff?: PartsOff; role: string }, key: PartKey): string | null {
  if (partOn(actor.partsOff, key)) return null;
  const who = actor.role === "owner" ? "Contact support if you need it." : "Ask your owner if you need it.";
  return `${PARTS[key].label} isn’t switched on for you. ${who}`;
}

/** The kinds of experiment and the switch each one has. */
export const EXPERIMENT_PARTS = { idea_test: "prove.idea", ad_test: "prove.ad", reaction: "prove.reaction", market: "prove.market" } as const satisfies Record<string, PartKey>;

/**
 * Tidies a list before it is saved: known parts only, and nothing under a part that is already off, so "Launch" off is
 * one entry. Turning Launch back on later then brings back everything under it, which is what the switch says.
 */
export function tidyPartsOff(off: readonly string[]): PartKey[] {
  const set = new Set(off);
  return PART_KEYS.filter((k) => set.has(k)).filter((k) => {
    for (let up = partParent(k); up; up = partParent(up)) if (set.has(up)) return false;
    return true;
  });
}

/** "Launch · Ads, Voice SMS" for the audit log; "Nothing off" for an empty list. */
export const partList = (off: readonly string[]): string => off.filter(isPart).map(partPath).join(", ") || "Nothing off";
