/**
 * Provider routing: which partner does each kind of work for a business. Provider names here are for the
 * super admin console only. Businesses see the `seenAs` labels.
 */
export const CAPABILITIES = ["sig", "con", "ver", "voice", "ai"] as const;
/** A routable capability: signals, contacts, verification, voice or AI. */
export type Capability = (typeof CAPABILITIES)[number];
/** The provider chosen for each capability. */
export type RouteChoices = Record<Capability, string>;

/** Provider choices for each capability (console only). */
export const OPTIONS: Record<Capability, readonly string[]> = {
  sig: ["TheirStack", "TheirStack + Trigify", "Off"],
  con: ["Apollo → Lusha → treg", "Apollo → Lusha", "Lusha → Apollo", "Apollo only"],
  ver: ["treg", "ZeroBounce", "NeverBounce", "MillionVerifier"],
  voice: ["Telnyx", "Customer RingCentral"],
  ai: ["OpenAI", "Claude", "Grok"],
};

/** [console label, what businesses see] */
export const LABELS: Record<Capability, [string, string]> = {
  sig: ["Buying signals", "Signals"],
  con: ["Contact data", "Contact Network"],
  ver: ["Verification", "Verify"],
  voice: ["Calls and texts", "Voice"],
  ai: ["AI model", "Assistant"],
};

/** Partner cost per lookup, in dollars. Signals and the default contact route use the pricing review of 2026-12-05
 * (TheirStack 3 credits a company at up to 1.27¢; Apollo → Lusha → Treg 7.2¢ a lookup at the conservative end). */
export const COST: Record<string, number> = {
  "TheirStack": 0.038, "TheirStack + Trigify": 0.048, "Off": 0,
  "Apollo → Lusha → treg": 0.072, "Apollo → Lusha": 0.09, "Lusha → Apollo": 0.12, "Apollo only": 0.07,
  "treg": 0.004, "ZeroBounce": 0.008, "NeverBounce": 0.007, "MillionVerifier": 0.0037,
  "Telnyx": 0, "Customer RingCentral": 0,
  "OpenAI": 0.02, "Claude": 0.025, "Grok": 0.015,
};
/** Treg is only asked after Apollo and Lusha both miss, so it adds little cost per lead and a few points of coverage (estimates until live). */
/** Share of lookups that find a person, by contact route. */
export const MATCH: Record<string, number> = { "Apollo → Lusha → treg": 0.89, "Apollo → Lusha": 0.86, "Lusha → Apollo": 0.88, "Apollo only": 0.74 };
/** The default provider for each capability. */
export const DEFAULT_ROUTE: RouteChoices = { sig: "TheirStack", con: "Apollo → Lusha → treg", ver: "treg", voice: "Telnyx", ai: "OpenAI" };
/** What a business pays for one verified lead, in dollars. */
export const LEAD_PRICE = 0.4;

/** Named routing presets the console offers. */
export const PRESETS: Record<string, { description: string; route: RouteChoices }> = {
  "Standard": { description: "Balanced cost and coverage", route: DEFAULT_ROUTE },
  "Lowest cost": { description: "Cheapest data first, finds fewer people", route: { ...DEFAULT_ROUTE, con: "Apollo only", ver: "MillionVerifier", ai: "Grok" } },
  "Highest coverage": { description: "Finds the most people, costs more", route: { ...DEFAULT_ROUTE, sig: "TheirStack + Trigify", con: "Lusha → Apollo" } },
};

/** Fills missing capabilities with the default route. */
export function withDefaults(partial: Partial<RouteChoices> | null | undefined): RouteChoices {
  return { ...DEFAULT_ROUTE, ...(partial ?? {}) };
}

/** Whether a value is an allowed choice for a capability. */
export function isValidChoice(cap: string, value: string): cap is Capability {
  return (CAPABILITIES as readonly string[]).includes(cap) && OPTIONS[cap as Capability].includes(value);
}

/** Estimated share of leads a route finds contacts for. */
export function matchRate(r: RouteChoices) { return MATCH[r.con] ?? 0.8; }
/** Estimated cost of one verified lead on a route, in dollars. */
export function costPerLead(r: RouteChoices) { return (COST[r.sig] + COST[r.con] + COST[r.ver] + COST[r.ai]) / matchRate(r); }
/** Estimated margin per lead on a route, in percent. */
export function marginPerLead(r: RouteChoices) { return Math.round(((LEAD_PRICE - costPerLead(r)) / LEAD_PRICE) * 100); }

/** Cheaper swaps the console suggests for one business (design: "Savings found"). */
export function savings(r: RouteChoices): { title: string; patch: Partial<RouteChoices>; savesCents: number }[] {
  const out: { title: string; patch: Partial<RouteChoices>; savesCents: number }[] = [];
  const add = (patch: Partial<RouteChoices>, title: string) =>
    out.push({ title, patch, savesCents: (costPerLead(r) - costPerLead({ ...r, ...patch })) * 100 });
  if (r.con === "Lusha → Apollo") add({ con: "Apollo → Lusha" }, "try Apollo before Lusha");
  if (r.ver === "ZeroBounce" || r.ver === "NeverBounce") add({ ver: "treg" }, "verify with treg");
  if (r.ai === "Claude") add({ ai: "OpenAI" }, "use OpenAI for drafts");
  return out;
}
