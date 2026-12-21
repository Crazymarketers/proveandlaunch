/**
 * The owner's ten sales setup screens (design flows, business steps 13 to 22): headings as drawn and the
 * settings each one saves. Parts that need systems not built yet (mailbox sending, the listening engine,
 * AI extraction) say so plainly instead of showing made-up numbers.
 */
export type FieldDef =
  | { k: string; type: "number"; label: string; help?: string; min: number; max: number; def: number }
  | { k: string; type: "text"; label: string; help?: string; placeholder?: string; max: number; def: string }
  | { k: string; type: "textarea"; label: string; help?: string; placeholder?: string; max: number; def: string }
  | { k: string; type: "select"; label: string; help?: string; options: [string, string][]; def: string }
  | { k: string; type: "toggle"; label: string; help?: string; def: boolean }
  | { k: string; type: "lines"; label: string; help?: string; placeholder?: string; max: number; def: string[] }
  | { k: string; type: "checks"; label: string; help?: string; options: [string, string][]; def: string[] };

/** One setup screen: its nav label, copy and fields. */
export type SectionDef = { key: string; nav: string; eyebrow: string; title: string; lede: string; fields: FieldDef[]; note?: string };

const HOURS: [string, string][] = Array.from({ length: 24 }, (_, h) => [String(h).padStart(2, "0") + ":00", `${((h + 11) % 12) + 1}:00 ${h < 12 ? "AM" : "PM"}`]);
const DAYS: [string, string][] = [["mon", "Mon"], ["tue", "Tue"], ["wed", "Wed"], ["thu", "Thu"], ["fri", "Fri"], ["sat", "Sat"], ["sun", "Sun"]];

/** Every setup screen, in order, with its fields. */
export const SETUP: SectionDef[] = [
  {
    key: "outcomes", nav: "Outcomes", eyebrow: "Sales settings · outcomes", title: "You pay for results.",
    lede: "Set the result your team is measured on. Progress below counts what your team actually logs.",
    fields: [
      { k: "metric", type: "select", label: "What counts as a result", options: [["meetings", "Meetings held"], ["won", "Deals won"], ["interested", "Interested buyers"]], def: "meetings" },
      { k: "goal", type: "number", label: "Target", help: "How many results per period.", min: 1, max: 10000, def: 20 },
      { k: "period", type: "select", label: "Period", options: [["month", "Each month"], ["quarter", "Each quarter"]], def: "month" },
    ],
  },
  {
    key: "campaigns", nav: "Campaigns & knowledge", eyebrow: "Sales settings · teach the engine before it searches", title: "Campaigns & knowledge",
    lede: "What you sell and who you sell to. Your team’s search starts from the customer profile you approve here.",
    note: "Reading files and drafting knowledge with AI isn’t switched on yet. Add links and notes now; nothing is used until you approve the profile.",
    fields: [
      { k: "campaignName", type: "text", label: "Campaign name", placeholder: "Texas dental clinics", max: 120, def: "" },
      { k: "objective", type: "textarea", label: "Objective", placeholder: "Book 20 demos with clinic owners this quarter", max: 600, def: "" },
      { k: "sources", type: "lines", label: "Teach us about your business", help: "Website pages, case studies or short notes. One per line.", placeholder: "https://yourbusiness.com/pricing", max: 30, def: [] },
      { k: "industries", type: "checks", label: "Industries", options: [["Dental clinics", "Dental clinics"], ["Property management", "Property management"], ["Freight & logistics", "Freight & logistics"], ["Med spas", "Med spas"], ["Software", "Software"]], def: [] },
      { k: "sizes", type: "checks", label: "Company size (staff)", options: [["1–10", "1–10"], ["11–50", "11–50"], ["51–200", "51–200"], ["201–1,000", "201–1,000"]], def: [] },
      { k: "region", type: "text", label: "Where they are", placeholder: "Texas", max: 120, def: "" },
      { k: "titles", type: "lines", label: "Job titles to reach", placeholder: "Practice owner", max: 30, def: [] },
      { k: "excludeTitles", type: "lines", label: "Exclude titles containing", placeholder: "Intern", max: 30, def: [] },
      { k: "icpApproved", type: "toggle", label: "Approve this ideal customer profile", help: "Only an approved profile is used to suggest prospects.", def: false },
    ],
  },
  {
    key: "listening", nav: "Listening", eyebrow: "Listening engine", title: "What should we listen for?",
    lede: "The buying signals to watch for, where, and when your sales shop is open.",
    note: "The listening engine isn’t running yet. These rules are saved now and used as soon as it starts. Nothing is spent until then.",
    fields: [
      { k: "signals", type: "checks", label: "Signals", options: [["hiring", "Hiring"], ["expanding", "Expanding or opening a location"], ["website", "New or changed website"]], def: ["hiring", "expanding"] },
      { k: "companies", type: "lines", label: "Companies to monitor", placeholder: "Acme Labs", max: 50, def: [] },
      { k: "competitors", type: "lines", label: "Competitors to monitor", placeholder: "A competitor’s name", max: 30, def: [] },
      { k: "excludeCompanies", type: "lines", label: "Never show these companies", help: "Current customers, partners or anyone you already work with.", placeholder: "Acme Labs", max: 100, def: [] },
      { k: "anyWords", type: "lines", label: "Match ANY of these words (OR)", help: "A signal counts if it mentions at least one.", placeholder: "front desk", max: 30, def: [] },
      { k: "allWords", type: "lines", label: "Must also include ALL of these (AND)", placeholder: "Texas", max: 10, def: [] },
      { k: "noneWords", type: "lines", label: "Skip anything that mentions (NOT)", placeholder: "volunteer", max: 30, def: [] },
      { k: "titles", type: "lines", label: "Job titles being advertised", placeholder: "Office manager", max: 30, def: [] },
      { k: "geo", type: "select", label: "Geographic restriction", options: [["tx-remote", "Texas + remote US roles"], ["us", "United States"], ["dfw", "Dallas–Fort Worth only"]], def: "us" },
      { k: "freshness", type: "select", label: "Signal freshness", options: [["1d", "Posted within 24 hours"], ["3d", "Within 3 days"], ["7d", "Within 7 days"]], def: "3d" },
      { k: "interval", type: "select", label: "Listening interval", help: "How often to check for new signals.", options: [["15m", "Every 15 minutes"], ["1h", "Every hour"], ["4h", "Every 4 hours"], ["1d", "Once a day"]], def: "1h" },
      { k: "timezone", type: "select", label: "Time zone", options: [["America/Chicago", "America/Chicago · Central Time"], ["America/New_York", "America/New_York · Eastern"], ["America/Denver", "America/Denver · Mountain"], ["America/Los_Angeles", "America/Los_Angeles · Pacific"]], def: "America/Chicago" },
      { k: "days", type: "checks", label: "Open days", options: DAYS, def: ["mon", "tue", "wed", "thu", "fri"] },
      { k: "opens", type: "select", label: "Opens", options: HOURS, def: "08:00" },
      { k: "closes", type: "select", label: "Closes", options: HOURS, def: "18:00" },
      { k: "holidays", type: "lines", label: "Holiday exclusions", help: "One date per line, like 2026-12-25.", placeholder: "2026-12-25", max: 40, def: [] },
      { k: "dailyCap", type: "number", label: "Most new signals per day", help: "Stops the team being flooded. Extra signals wait for the next day.", min: 1, max: 1000, def: 50 },
      { k: "active", type: "toggle", label: "Start listening", help: "Turns on as soon as the listening engine runs. Nothing is spent before then.", def: false },
    ],
  },
  {
    key: "signal", nav: "Signal rules", eyebrow: "Listening · buying signal", title: "Signal rules",
    lede: "What happens when a company shows a buying signal. Below are the signals already found in your prospects.",
    fields: [
      { k: "minRelevance", type: "select", label: "Show signals with", options: [["high", "High relevance only"], ["medium", "Medium relevance or higher"], ["any", "Any relevance"]], def: "medium" },
      { k: "onSignal", type: "select", label: "When one is found", options: [["list", "Add the company to a list for review"], ["notify", "Only tell the owner"]], def: "list" },
    ],
  },
  {
    key: "enrichment", nav: "Enrichment", eyebrow: "Enrichment & data quality", title: "From opportunity to an accurate, callable contact without wasting credits",
    lede: "Every email is checked before anyone uses it. You’re charged only when a verified detail comes back.",
    fields: [
      { k: "autoSuppressInvalid", type: "toggle", label: "Automatically suppress invalid emails from outreach", def: true },
      { k: "reverifyDays", type: "select", label: "Re-verify emails older than", options: [["30", "30 days"], ["60", "60 days"], ["90", "90 days"]], def: "90" },
    ],
  },
  {
    key: "email", nav: "Email & deliverability", eyebrow: "Email & deliverability", title: "Email & deliverability",
    lede: "The mailboxes your team sends from, and the footer and limits every prospecting email follows.",
    fields: [
      { k: "footer", type: "textarea", label: "Compliance footer (added to every prospecting email)", help: "A physical postal address and a working opt-out are required (CAN-SPAM). Email sequences also add one-click unsubscribe headers automatically.",
        placeholder: "Your Business LLC · 1400 Main St, Dallas, TX 75202\nNot interested? Reply “stop” or unsubscribe with one click.", max: 600, def: "" },
      { k: "privacyUrl", type: "text", label: "Privacy notice link", help: "Needed to email people in the UK or EU found through prospect search: the first email tells them where their details came from and links here (GDPR Article 14).",
        placeholder: "https://yourbusiness.com/privacy", max: 300, def: "" },
      { k: "dailyLimit", type: "select", label: "Most emails each person can send from their mailbox per day", help: "Mailbox providers flag accounts that suddenly send a lot. Start low and raise it slowly.",
        options: [["25", "25 a day"], ["50", "50 a day"], ["100", "100 a day"], ["200", "200 a day"]], def: "50" },
      { k: "sendingDomain", type: "text", label: "Sending domain", help: "For high volume, send prospecting email from a secondary domain so your main domain’s reputation stays protected.", placeholder: "yourbusiness-mail.com", max: 200, def: "" },
      { k: "sharedMailbox", type: "text", label: "Team continuity mailbox", placeholder: "sales@yourbusiness.com", max: 200, def: "" },
      { k: "mirror", type: "toggle", label: "Mirror every sales thread to the shared mailbox", def: true },
      { k: "sendAsTeam", type: "toggle", label: "Allow “send as team” when a lead has no owner", def: false },
    ],
  },
  {
    key: "compliance", nav: "Compliance & opt-outs", eyebrow: "Compliance & opt-outs · follow-ups stop the moment someone says no", title: "Compliance & opt-outs",
    lede: "People and companies on this list never appear in search, lists or outreach, for anyone on your team.", fields: [],
  },
  {
    key: "review", nav: "Human review", eyebrow: "Human Review Center", title: "Automation prepares. People decide.",
    lede: "Anything that needs a person waits here. Resolved items are recorded in Activity.",
    fields: [
      { k: "holdUnverified", type: "toggle", label: "Hold contacts with unverified emails for review before anyone emails them", def: true },
    ],
  },
  {
    key: "reports", nav: "Reports", eyebrow: "Reports", title: "Team reports",
    lede: "Calls, meetings and outcomes for the last 30 days, and every deal. Reps aren’t ranked on call volume alone.", fields: [],
  },
  {
    key: "continuity", nav: "Rep continuity", eyebrow: "Rep continuity · nothing is lost when people leave", title: "Rep continuity",
    lede: "Hand everything one person holds to someone else. Every call, note and stage change stays with the lead, not the person.", fields: [],
  },
];

/** One tab inside a setup screen (handoff 2.13 to 2.22). form: the section's settings form shows on this tab. */
export type TabDef = { key: string; label: string; form?: boolean };

/** The tabs inside each setup screen, as drawn. The first tab is the default. */
export const TABS: Record<string, TabDef[]> = {
  outcomes: [{ key: "results", label: "Results", form: true }, { key: "ledger", label: "Outcome ledger" }, { key: "contract", label: "Contract & pricing" }, { key: "roi", label: "ROI" }],
  campaigns: [{ key: "teach", label: "Teach us", form: true }, { key: "knowledge", label: "Living knowledge base" }],
  enrichment: [{ key: "fields", label: "Contact fields" }, { key: "verification", label: "Email verification", form: true }, { key: "phones", label: "Phone data" },
    { key: "duplicates", label: "Duplicates" }, { key: "ai", label: "AI prospect intelligence" }, { key: "preview", label: "Test & preview" }],
  email: [{ key: "mailboxes", label: "Mailboxes" }, { key: "domain", label: "Domain authentication" }, { key: "policy", label: "Sending policy", form: true }, { key: "health", label: "Health" }],
  compliance: [{ key: "suppression", label: "Suppression list" }, { key: "detection", label: "AI detection" }, { key: "regions", label: "Regional rules" }, { key: "requests", label: "Data requests" }, { key: "log", label: "Log" }],
  review: [{ key: "queues", label: "Review queues" }, { key: "policy", label: "Automation policy", form: true }, { key: "audit", label: "Audit trail" }],
  reports: [{ key: "executive", label: "Executive" }, { key: "speed", label: "Speed to lead" }, { key: "sellers", label: "Salespeople" }, { key: "providers", label: "Providers" },
    { key: "campaigns", label: "Campaign intelligence" }, { key: "exports", label: "Exports" }],
  continuity: [{ key: "transfer", label: "Transfer wizard" }, { key: "memory", label: "Relationship memory" }, { key: "risk", label: "Coverage risk" }, { key: "history", label: "History" }],
};

/** The listening wizard's six steps (2.15): which fields each step shows. Step 6 is the summary. */
export const LISTEN_STEPS: { label: string; fields: string[] }[] = [
  { label: "Signals", fields: ["signals", "titles"] },
  { label: "Companies", fields: ["companies", "competitors", "excludeCompanies"] },
  { label: "Keyword rules", fields: ["anyWords", "allWords", "noneWords"] },
  { label: "Where", fields: ["geo", "freshness"] },
  { label: "When", fields: ["interval", "timezone", "days", "opens", "closes", "holidays", "dailyCap"] },
  { label: "Review & start", fields: ["active"] },
];

/** The setup screen for a key. */
export const sectionOf = (k: string) => SETUP.find((s) => s.key === k);

/** Fills in defaults for anything not saved yet. */
export function withDefaults(s: SectionDef, saved: Record<string, unknown> | undefined): Record<string, unknown> {
  return Object.fromEntries(s.fields.map((f) => [f.k, saved?.[f.k] ?? f.def]));
}
