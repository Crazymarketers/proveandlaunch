import { z } from "zod";
import { REDACTED, cleanText, neutralize } from "@/shared/security/prompt-guard";
import { AD_GOALS } from "../types";
import { PANEL } from "../models/idea-test/inputs";

/**
 * The smart brief's fields: what each one holds, its label, how a suggestion from the media service is checked, and
 * how the kept values fill each research model's form (prefillFromBrief). Pure: no database, no network.
 *
 * Suggestions come from a model reading the business's own words, website and files, so every value is checked
 * against the field's schema, its text cleaned and instruction-like sentences replaced, and its sources limited to
 * the ones that exist (else "estimate"). A person's own edit is checked by the same schema.
 */

const safe = (max: number) => z.string().transform((s) => neutralize(cleanText(s, max)).text.replace(/\b(?:https?:\/\/|www\.)\S+/gi, "").replace(/\s+/g, " ").trim())
  .pipe(z.string().min(1).max(max));
// A list item that held an instruction is dropped whole (not kept as the "[removed...]" marker).
const words = (n: number, max: number) => z.array(z.string()).transform((xs) => [...new Set(xs.map((x) => safe(max).safeParse(x)).flatMap((r) => (r.success && !r.data.includes(REDACTED) ? [r.data] : [])))].slice(0, n))
  .pipe(z.array(z.string()).min(1));

/** The value schema of every field. */
export const FIELD_VALUES = {
  business_type: safe(300),
  offer: safe(300),
  price: z.object({ amount: z.number().positive().max(1_000_000), currency: z.string().regex(/^[A-Z]{3}$/), period: z.enum(["one_time", "monthly", "yearly"]) }).strict(),
  market: z.enum(["b2b", "b2c"]),
  goal: z.enum(AD_GOALS),
  industries: words(10, 80),
  segments: words(6, 120),
  buyer_roles: words(10, 80),
  job_titles: words(15, 80),
  company_sizes: words(6, 40),
  locations: words(10, 80),
  team_size: safe(120),
  competitors: words(6, 80),
  recommended_test: z.enum(["ad_test", "idea_test", "reaction", "market"]),
  focus_group_size: z.number().int().min(10).max(200),
  questions: words(8, 300),
  outcome_target: safe(300),
} as const;

/** A brief field. */
export type BriefField = keyof typeof FIELD_VALUES;
/** Every field, in the order they are shown. */
export const BRIEF_FIELDS = Object.keys(FIELD_VALUES) as BriefField[];
/** A field's value. */
export type FieldValue<F extends BriefField> = z.output<(typeof FIELD_VALUES)[F]>;
/** Every field's value, any of them missing. */
export type BriefValues = { [F in BriefField]?: FieldValue<F> };

/** What each field is called on screen. */
export const FIELD_LABELS: Record<BriefField, string> = {
  business_type: "What you do", offer: "Your offer", price: "Price", market: "Who you sell to", goal: "Goal",
  industries: "Industries", segments: "Customer segments", buyer_roles: "Buyer roles", job_titles: "Job titles",
  company_sizes: "Company sizes", locations: "Locations", team_size: "Team size", competitors: "Competitors",
  recommended_test: "Test to run", focus_group_size: "Focus group size", questions: "Questions to ask", outcome_target: "Outcome to aim for",
};

/** One suggestion as kept: the value, which sources it came from ("estimate" when inferred), how sure, and why. */
export type Suggestion = { value: unknown; sources: string[]; confidence: "low" | "medium" | "high"; why: string };

/** Checks the media service's suggestions. Anything that doesn't fit its field is dropped; sources must exist. */
export function checkSuggestions(raw: unknown, sourceIds: Set<string>): Partial<Record<BriefField, Suggestion>> {
  const out: Partial<Record<BriefField, Suggestion>> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const f of BRIEF_FIELDS) {
    const s = (raw as Record<string, unknown>)[f] as { value?: unknown; sources?: unknown; confidence?: unknown; why?: unknown } | undefined;
    if (!s || typeof s !== "object") continue;
    const v = FIELD_VALUES[f].safeParse(s.value);
    if (!v.success) continue;
    const sources = (Array.isArray(s.sources) ? s.sources : []).filter((x): x is string => typeof x === "string" && sourceIds.has(x)).slice(0, 6);
    const estimate = sources.length === 0;
    const why = typeof s.why === "string" ? safe(300).safeParse(s.why) : null;
    out[f] = {
      value: v.data, sources: estimate ? ["estimate"] : [...new Set(sources)],
      confidence: estimate ? "low" : s.confidence === "high" || s.confidence === "low" ? s.confidence : "medium",
      why: why?.success ? why.data : "",
    };
  }
  return out;
}

/** Checks a person's own value for a field. */
export function checkFieldValue<F extends BriefField>(field: F, value: unknown): { ok: true; value: FieldValue<F> } | { ok: false; error: string } {
  const r = FIELD_VALUES[field].safeParse(value);
  return r.success ? { ok: true, value: r.data as FieldValue<F> } : { ok: false, error: `Check the ${FIELD_LABELS[field].toLowerCase()}.` };
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(n)));
const PRICING: Record<"one_time" | "monthly" | "yearly", "one_time" | "subscription_monthly" | "subscription_annual"> = { one_time: "one_time", monthly: "subscription_monthly", yearly: "subscription_annual" };

/**
 * Fills a research model's form from the brief: the experiment brief and audience, and the model's own inputs as far
 * as the brief knows them. Defaults only: the person still checks and can change every one before saving.
 */
export function prefillFromBrief(b: { description: string; audience: string | null; answers: string[]; values: BriefValues }, modelType: "ad_test" | "idea_test" | "reaction" | "market") {
  const v = b.values;
  const brief = [b.description, ...b.answers].join("\n").slice(0, 4000);
  const who = b.audience ?? [v.buyer_roles?.join(", "), v.segments?.join(", "), v.industries?.length ? `in ${v.industries.join(", ")}` : ""].filter(Boolean).join(" ");
  const audience = {
    description: (who || `Buyers of ${v.offer ?? v.business_type ?? "the product"}`).slice(0, 1000),
    industries: (v.industries ?? []).slice(0, 10), companySizes: (v.company_sizes ?? []).slice(0, 6),
    locations: (v.locations ?? []).slice(0, 10), jobTitles: (v.job_titles ?? v.buyer_roles ?? []).slice(0, 15),
  };
  const size = v.focus_group_size;
  const segments = (v.segments ?? []).slice(0, 6), questions = (v.questions ?? []).slice(0, 8);
  if (modelType === "ad_test")
    return { brief, audience, inputs: { ...(v.goal ? { goal: v.goal } : {}), segments, questions, ...(size ? { personaCount: clamp(size, 10, 50) } : {}) } };
  if (modelType === "idea_test") {
    const market = v.market ?? "b2b";
    let personas = size ? clamp(size, PANEL.min, PANEL.max) : undefined;
    if (personas && market === "b2b") personas = Math.max(PANEL.b2bGroup * 4, personas - (personas % PANEL.b2bGroup));
    return {
      brief, audience,
      inputs: {
        problem: b.description.slice(0, 1500), market,
        ...(v.price ? { pricing: { currency: v.price.currency, proposedPrice: v.price.amount, model: PRICING[v.price.period] } } : {}),
        alternatives: (v.competitors ?? []).slice(0, 6).map((name) => ({ name, kind: "competitor" as const })),
        segments, questions, ...(personas ? { personaCount: personas } : {}),
      },
    };
  }
  if (modelType === "reaction")
    return { brief, audience, inputs: { competitors: (v.competitors ?? []).slice(0, 5).map((name) => ({ name })), questions, ...(size ? { personaCount: clamp(size, 20, 200) } : {}) } };
  return {
    brief, audience,
    inputs: {
      product: { ...(v.business_type ? { name: v.business_type.slice(0, 80) } : {}), ...(v.industries?.[0] ? { category: v.industries[0] } : {}),
        ...(v.market ? { sells: v.market } : {}), ...(v.price ? { price: v.price } : {}) },
      ...(size ? { personaCount: clamp(size, 20, 100) } : {}),
    },
  };
}
