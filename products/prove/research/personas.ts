/**
 * The persona builder. Personas are evidence-backed: every need and objection comes from the audience a person defined,
 * the business's own sales history (anonymised counts), the gathered evidence, or what real customers said (Learning).
 * Each persona lists the evidence behind it.
 *
 * PersonaWriter is a port: the demo writer below is deterministic (no network, no LLM, no cost) so the whole flow can be
 * built and tested; a live writer can replace it later behind the same shape.
 */
import { createHash } from "node:crypto";
import type { AudienceFacts } from "@/products/launch/sales";
import { keywords } from "./evidence";
import type { Audience, ExperimentInputs, Inputs, MarketInputs, PersonaEvidence, PersonaFields, PersonaProfile } from "./types";
import type { UseCase } from "./use-case";
import type { ReadPost, Voice } from "./discussions";
import { PLACE_LABELS } from "@/platform/integrations";
import type { GroupKind } from "./panel-plan";
import { moodObjection, type LocalContext } from "./local";

/** One piece of evidence a persona rests on, with its source. */
export type StoredEvidence = { ref: string; source: string; kind: "web" | "document" | "dataset" | "business_data"; title: string; url: string | null; publishedAt: string | null; snippet: string };
/** A real phrase from results, its category and share. */
export type GroundingPhrase = { text: string; category: string; share: number };
/** What a persona writer gets for one persona. */
export type WriterInput = {
  tenantId: string; brief: string; audience: Audience; inputs: ExperimentInputs; segment: string; index: number;
  facts: AudienceFacts | null; evidence: StoredEvidence[]; grounding: GroundingPhrase[];
  /** What we understood about the business (use-case.ts). Every persona is written from it when there is one. */
  useCase?: UseCase | null;
  /** The group of real speakers online this persona is written from (discussions.ts), with a few of their posts. */
  voice?: (Voice & { quotes: ReadPost[] }) | null;
  /** The part this persona's group plays in the decision and why it's in the room (panel-plan.ts). */
  group?: { kind: GroupKind; why: string } | null;
  /** Recent local news in the business's country and the money mood it shows (local.ts). */
  local?: LocalContext | null;
};
/** A drafted persona with the evidence it rests on. */
export type DraftPersona = PersonaFields & { evidence: PersonaEvidence[] };
/** Writes personas from evidence: the demo writer or a live model. */
export interface PersonaWriter {
  readonly engine: "demo" | "live";
  write(i: WriterInput): Promise<DraftPersona>;
  /** Writes `count` different people for one group in one go (a live model does this in a single call). Optional. */
  writeGroup?(i: WriterInput, count: number): Promise<DraftPersona[]>;
}

/**
 * How a person approaches a purchase. Two people in the same role are never the same person: each gets a mindset, and the
 * group's part in the decision sets which mindsets come first (the people likely to say no start with a sceptic).
 */
export const MINDSETS = [
  { key: "pragmatist", label: "Needs proof", habit: "Wants numbers and a customer like them before saying yes", objection: "Wants proof from a business like theirs before committing" },
  { key: "sceptic", label: "Sceptic", habit: "Assumes claims are exaggerated until shown otherwise", objection: "Doesn’t believe the claims yet" },
  { key: "early", label: "Early adopter", habit: "Likes trying new things first and tells peers about them", objection: "Will drop it quickly if the first week disappoints" },
  { key: "price", label: "Price-conscious", habit: "Compares prices line by line and asks for a discount", objection: "Will push back on price and ask what’s cheaper" },
  { key: "status_quo", label: "Happy with today", habit: "Sticks with what works and avoids change", objection: "Doesn’t see why to change what already works" },
] as const;
/** One persona mindset. */
export type Mindset = (typeof MINDSETS)[number];
const MINDSET_ORDER: Record<GroupKind, Mindset["key"][]> = {
  decides: ["pragmatist", "price", "sceptic", "early", "status_quo"],
  uses: ["early", "pragmatist", "status_quo", "sceptic", "price"],
  influences: ["price", "sceptic", "pragmatist", "status_quo", "early"],
  doubts: ["sceptic", "status_quo", "price", "pragmatist", "early"],
  suggested: ["pragmatist", "sceptic", "early", "price", "status_quo"],
};
/** The mindset of the index-th person in a group that plays this part. */
export function mindsetFor(kind: GroupKind | null | undefined, index: number): Mindset {
  const key = MINDSET_ORDER[kind ?? "suggested"][index % MINDSETS.length];
  return MINDSETS.find((m) => m.key === key)!;
}

/**
 * Income as a band people in that country would recognise. US dollar figures are only used for the United States:
 * elsewhere the band is relative to the country, so we don't invent local salaries.
 */
export function incomeFor(level: "senior" | "manager" | "staff", country: string | null): string {
  if (!country || /^(united states|usa|us)$/i.test(country)) {
    if (!country) return level === "senior" ? "Senior-level income" : level === "manager" ? "Manager-level income" : "Staff-level income";
    return level === "senior" ? "$120k–$200k a year" : level === "manager" ? "$70k–$110k a year" : "$45k–$70k a year";
  }
  return level === "senior" ? `Top 10% of earners in ${country}` : level === "manager" ? `Upper-middle income in ${country}` : `Middle income in ${country}`;
}

/** Learning categories (price, timing, fit, trust, competitor, authority, need, other): all but "other" are objections. */
export const isObjection = (category: string) => category.trim().toLowerCase() !== "other";
const SENIOR = /owner|founder|director|head|chief|vp|vice president|partner|ceo|cfo|coo|cmo|president/i;
const MANAGER = /manager|lead|supervisor|coordinator/i;
const OUTCOME_OBJECTION: Record<string, string> = {
  too_expensive: "Price feels high for what it does",
  not_now: "Not a priority this quarter",
  wrong_fit: "Not sure it fits how the team works today",
};

function seeded(s: string) {
  let x = createHash("sha256").update(s).digest().readUInt32BE(0) || 1;
  return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
}
const at = <T>(xs: readonly T[], i: number, fallback: T) => (xs.length ? xs[i % xs.length] : fallback);
const cap = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
const ev = (e: StoredEvidence, note?: string): PersonaEvidence => ({ title: cap(e.title, 300), url: e.url, publishedAt: e.publishedAt, kind: e.kind, ...(note ? { note: cap(note, 300) } : {}) });

/** The demo persona writer: builds personas from the evidence and audience with no model. */
export const demoWriter: PersonaWriter = {
  engine: "demo",
  async write(i) {
    const rnd = seeded(`${i.tenantId}|${i.segment}|${i.index}|${i.brief.slice(0, 200)}`);
    const a = i.audience;
    const uc = i.useCase ?? null;
    // A group name a person typed is a hint about who they mean: its role comes from the business's buyers and users
    // when the name mentions one ("Sarah the cautious office manager" → Office manager), and the name itself is kept.
    const seg = i.segment.toLowerCase();
    const known = [...(uc?.buyers ?? []), ...(uc?.users ?? []), ...a.jobTitles].filter((t) => t.length <= 80);
    const matched = known.find((t) => seg.includes(t.toLowerCase()) || t.toLowerCase().includes(seg));
    const role = cap(matched ?? (a.jobTitles.length && !a.jobTitles.some((t) => t.toLowerCase() === seg) ? at(a.jobTitles, i.index, "Decision maker") : i.segment), 120);
    const typed = "segments" in i.inputs && Array.isArray(i.inputs.segments) && i.inputs.segments.some((x) => x.toLowerCase() === seg) && seg !== role.toLowerCase();
    const senior = SENIOR.test(role), manager = !senior && MANAGER.test(role);
    const mind = mindsetFor(i.group?.kind, i.index);
    const local = i.local ?? null;
    const topWonIndustry = i.facts?.wonBy.industry[0]?.label, topWonSize = i.facts?.wonBy.sizeBand[0]?.label;
    // Market focus groups are one group per market: those personas live in that market.
    const market = "markets" in i.inputs ? marketGroups(i.inputs).find((g) => g.name.toLowerCase() === i.segment.toLowerCase()) : undefined;
    const location = cap(market ? market.market.name : at(a.locations, i.index, uc?.country ?? local?.country ?? "Not specified"), 80);
    const demographics = {
      ageBand: senior ? "45–60" : manager ? "35–50" : "25–40",
      location,
      companySize: cap(at(a.companySizes, i.index + Math.floor(rnd() * 3), topWonSize ?? "11–50"), 40),
      industry: cap(at(a.industries, i.index, topWonIndustry ?? "General"), 80),
    };
    const income = incomeFor(senior ? "senior" : manager ? "manager" : "staff", market ? market.market.name : local?.country ?? uc?.country ?? (a.locations[0] || null));
    const kw = keywords(i.brief, 3);
    const job = uc?.jobs[i.index % Math.max(1, uc.jobs.length)];
    const needs = [
      job ? (uc!.basis === "basic" ? `Something that ${job.charAt(0).toLowerCase()}${job.slice(1)}` : job) : kw[0] ? `Less time lost to ${kw[0]}` : "Less time lost to manual work",
      senior ? "A clear return within one quarter" : "Something the team will actually use",
      `Proof it works for ${demographics.industry.toLowerCase()} businesses like theirs`,
    ];
    // What this persona's voice praises becomes a need; what it criticises becomes an objection.
    const vc = i.voice ?? null;
    if (vc?.praises[0]) needs.splice(1, 0, `Wants ${vc.praises[0]}`);
    const baseHabits = senior
      ? ["Asks peers and industry groups before buying", "Decides quickly when the numbers are clear"]
      : manager ? ["Compares options side by side before recommending one", "Reads reviews and watches short demos"]
        : ["Searches online for how-to answers", "Tries free versions before asking for budget"];
    const habits = [mind.habit, ...baseHabits];

    const evidence: PersonaEvidence[] = [];
    const objections: string[] = [mind.objection];
    // The money mood in their country, from this month's local news.
    const mood = moodObjection(local, uc?.market ?? "unknown");
    if (mood) objections.push(cap(mood, 200));
    const news = local?.headlines ?? [];
    if (news.length) { const h = news[i.index % news.length]; evidence.push({ title: cap(`Local news in ${local!.country}: ${h.title}`, 300), url: h.url, publishedAt: h.publishedAt, kind: "web", note: "What people there are reading about right now" }); }
    // Real customer words first (Learning), then the business's own outcome tags and lost reasons, then a default.
    for (const c of vc?.criticises.slice(0, 2) ?? []) objections.push(cap(`Has seen people complain about ${c}`, 200));
    for (const q of vc?.quotes.slice(0, 2) ?? []) {
      evidence.push({ title: cap(`What people say in ${PLACE_LABELS[q.place]}`, 300), url: q.url, publishedAt: q.publishedAt, kind: "web", note: cap(`“${q.text}”`, 300) });
    }
    const said = i.grounding.filter((g) => isObjection(g.category)).slice(0, 2);
    for (const g of said) objections.push(cap(g.text, 200));
    if (said.length) evidence.push({ title: "What real customers said", url: null, publishedAt: null, kind: "customer_words", note: cap(said.map((g) => `“${g.text}”`).join(" "), 300) });
    const outcomesItem = i.evidence.find((e) => e.source === "business_data" && /outcomes/i.test(e.title));
    const tags = (i.facts?.outcomes ?? []).filter((o) => OUTCOME_OBJECTION[o.label]).slice(0, 2);
    for (const t of tags) objections.push(OUTCOME_OBJECTION[t.label]);
    if (tags.length && outcomesItem) evidence.push(ev(outcomesItem, `Outcome tags: ${tags.map((t) => `${t.label.replace("_", " ")} (${t.n})`).join(", ")}`));
    const reasons = i.facts?.lostReasons.slice(0, 1) ?? [];
    for (const r of reasons) objections.push(cap(`Lost-deal pattern: ${r.label}`, 200));
    const reasonsItem = i.evidence.find((e) => e.source === "business_data" && /lost/i.test(e.title));
    if (reasons.length && reasonsItem) evidence.push(ev(reasonsItem));
    // What the business itself is up against: what it replaces, how risky the switch is, the price level.
    if (uc?.replaces[0]) objections.push(cap(`Not sure it beats ${uc.replaces[0]}`, 200));
    if (uc?.switchRisk === "high") objections.push("Worried switching will disrupt how things work today");
    if (uc?.priceLevel === "high") objections.push(uc.market === "b2c" ? "Price feels high for something to try" : "Price feels high for a business this size");
    const history = i.evidence.find((e) => e.source === "business_data" && /who you win/i.test(e.title));
    if (history) evidence.push(ev(history, "Company size and industry follow the deals this business wins"));
    // One or two outside sources per persona, spread across the panel.
    const outside = i.evidence.filter((e) => e.source !== "business_data");
    for (let k = 0; k < Math.min(2, outside.length); k++) evidence.push(ev(outside[(i.index * 2 + k) % outside.length], "Market context"));

    const profile = profileFor(i, senior, manager);

    return {
      profile,
      segment: cap(i.segment, 120),
      label: cap(`${typed ? i.segment : `${role}, ${location}`} · ${mind.label}`, 120),
      role,
      demographics,
      income,
      needs: needs.map((x) => cap(x, 200)),
      habits,
      objections: [...new Set(objections)].slice(0, 8),
      evidence: evidence.slice(0, 8),
    };
  },
};

/**
 * A persona's profile (finding IND-014): their part in the decision, what sets them looking, how they judge options,
 * what they use today and where they find out. Each field comes from the business's own use case or the group's part in
 * the decision when there is one; otherwise it is a sensible default for the seniority and is listed in `assumed`, so
 * the screen marks it as a guess and nobody reads it as a finding.
 */
export function profileFor(i: WriterInput, senior: boolean, manager: boolean): PersonaProfile {
  const uc = i.useCase ?? null;
  const assumed: PersonaProfile["assumed"] = [];
  const kind = i.group?.kind;
  const buyingRole: PersonaProfile["buyingRole"] = kind && kind !== "suggested" ? kind : senior ? "decides" : "uses";
  if (!kind || kind === "suggested") assumed.push("buyingRole");
  const fromUc = uc?.triggers[i.index % Math.max(1, uc.triggers.length)];
  const trigger = cap(fromUc || (senior ? "A cost or a missed target they can’t ignore any more" : "A task that keeps going wrong at work"), 200);
  if (!fromUc) assumed.push("trigger");
  const criteria = [
    uc?.priceLevel === "high" ? "Price against what it saves" : "Value for money",
    senior ? "Proof from a business like theirs" : "Easy for the team to use",
    uc?.switchRisk === "high" ? "How little it disrupts today’s work" : "How quickly it works",
  ];
  if (!uc) assumed.push("criteria");
  const currentSolution = cap(uc?.replaces[0] || "Does it by hand or with general tools", 200);
  if (!uc?.replaces[0]) assumed.push("currentSolution");
  // Where people find out is never in the brief, so it is always marked as assumed until real data says otherwise.
  const channels = senior ? ["Peers and industry groups", "Search"] : manager ? ["Reviews and comparison sites", "Short demos"] : ["Search", "Social media"];
  assumed.push("channels");
  return { buyingRole, trigger, criteria, currentSolution, channels, assumed };
}

let writer: PersonaWriter | null = null;
/** The persona writer in use: a test override, else `normal` (the live writer, which falls back to the demo one). */
export const personaWriter = (normal: PersonaWriter = demoWriter) => writer ?? normal;
/** Tests only (null puts the normal writer back). */
export function setPersonaWriterForTests(w: PersonaWriter | null) { writer = w; }

/** Market groups: one per market, named by the market (with its country code when two markets share a name). */
export function marketGroups(inputs: MarketInputs): { name: string; market: MarketInputs["markets"][number] }[] {
  const n = (m: { name: string }) => inputs.markets.filter((x) => x.name.toLowerCase() === m.name.toLowerCase()).length;
  return inputs.markets.map((m) => ({ name: n(m) > 1 ? `${m.name} (${m.countryCode})` : m.name, market: m }));
}

/** The groups a focus group is split into: the panel view's segments (Reaction: stakeholder groups; Market: one per market), else the job titles, else one group. */
export function segmentsFor(audience: Audience, inputs: Inputs): string[] {
  const s = inputs.segments.length ? inputs.segments : audience.jobTitles.slice(0, 4);
  return s.length ? s : ["Buyers"];
}

/** Spreads n personas over the segments as evenly as possible, earlier segments first. */
export function spread(n: number, segments: string[]): { name: string; count: number }[] {
  const base = Math.floor(n / segments.length), rest = n % segments.length;
  return segments.map((name, i) => ({ name, count: base + (i < rest ? 1 : 0) })).filter((g) => g.count > 0);
}

/** Folds what real customers said into a stored persona (for a refresh): new objections first, evidence noted once. */
export function withGrounding(p: { objections: string[]; evidence: PersonaEvidence[] }, phrases: GroundingPhrase[]) {
  const said = phrases.filter((g) => isObjection(g.category)).slice(0, 3).map((g) => cap(g.text, 200));
  if (!said.length) return p;
  const evidence = [{ title: "What real customers said", url: null, publishedAt: null, kind: "customer_words" as const, note: cap(said.map((s) => `“${s}”`).join(" "), 300) },
    ...p.evidence.filter((e) => e.kind !== "customer_words")].slice(0, 8);
  return { objections: [...new Set([...said, ...p.objections])].slice(0, 8), evidence };
}
