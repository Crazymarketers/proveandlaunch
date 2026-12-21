/**
 * What a business sends in for an Idea test: the problem the idea solves, its proposed price and pricing model, the
 * alternatives buyers have today, and whether it sells to businesses or consumers. The idea itself is the experiment's
 * brief and the target customer is its audience, as for every research model.
 */
import { z } from "zod";

/** The pricing models an Idea test accepts. */
export const PRICING_MODELS = ["subscription_monthly", "subscription_annual", "one_time", "usage_based", "per_seat", "freemium"] as const;
/** How the idea is priced. */
export type PricingModel = (typeof PRICING_MODELS)[number];
/** Prices that recur, so retention measures "still paying". A one-time price measures "still using". */
export const RECURRING: readonly PricingModel[] = ["subscription_monthly", "subscription_annual", "usage_based", "per_seat", "freemium"];

/** How each pricing model is shown. */
export const PRICING_MODEL_LABELS: Record<PricingModel, string> = {
  subscription_monthly: "Monthly subscription", subscription_annual: "Annual subscription", one_time: "One-time price",
  usage_based: "Pay as you go", per_seat: "Per seat", freemium: "Free plan with paid upgrade",
};

/** Focus group size limits for the Idea test. */
export const PANEL = { min: 10, max: 60, default: 24, b2bGroup: 3 } as const;
/** Retention horizons (months) a business may choose. */
export const HORIZONS = [3, 6, 12] as const;
const MAX_PRICE = 1_000_000;

// Same cleaning as the rest of the research inputs: control and direction-override characters removed.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F​-‏‪-‮⁦-⁩]/g;
const clean = (s: string) => s.replace(CONTROL, "").trim();
const text = (min: number, max: number, what: string) =>
  z.string().transform(clean).pipe(z.string().min(min, `${what} needs at least ${min} characters`).max(max, `${what} can be up to ${max} characters`));

const cents = (v: number) => Math.round(v * 100) / 100;
const price = (what: string) => z.number({ message: `${what} must be a number` }).positive(`${what} must be more than 0`).max(MAX_PRICE, `${what} can be up to ${MAX_PRICE.toLocaleString("en-US")}`).transform(cents);

/** Rounds a price to an ending people use: .99 under 10, whole numbers ending in 9 from 10 up. Under 1, to the cent. */
function friendly(v: number, proposed: number): number {
  let r: number;
  if (proposed < 1) r = cents(v);
  else if (proposed < 10) r = cents(Math.round(v + 0.01) - 0.01);
  else r = Math.round((v + 1) / 10) * 10 - 1;
  return r > 0 ? r : cents(v);
}

/** The default price points: 0.6×, 1×, 1.4× and 2× the proposed price. The proposed price is always tested as given. */
export function derivePricePoints(proposed: number): number[] {
  const pts = [0.6, 1.4, 2].map((m) => friendly(proposed * m, proposed)).filter((p) => p > 0);
  return [...new Set([...pts, proposed])].sort((a, b) => a - b);
}

const Pricing = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/, "Use a three-letter currency code, like USD").default("USD"),
  proposedPrice: price("The proposed price"),
  model: z.enum(PRICING_MODELS, { message: "Pick a pricing model" }),
  unit: text(1, 40, "The price unit").optional(),
  pricePoints: z.array(price("Each price point")).min(3, "Test at least 3 price points").max(6, "Test up to 6 price points")
    .refine((xs) => new Set(xs).size === xs.length, "Each price point must be different").optional(),
}).strict().transform((p) => ({
  ...p,
  pricePoints: p.pricePoints ? [...new Set([...p.pricePoints, p.proposedPrice])].sort((a, b) => a - b) : derivePricePoints(p.proposedPrice),
}));

const Alternative = z.object({
  name: text(1, 80, "The alternative's name"),
  kind: z.enum(["competitor", "diy", "do_nothing", "other"]),
  description: text(1, 600, "The alternative's description").optional(),
  price: text(1, 80, "The alternative's price").optional(),
}).strict();

const DO_NOTHING: z.output<typeof Alternative> = { name: "Doing nothing", kind: "do_nothing", description: "Carry on as today without buying anything new." };

/** Validates the Idea test form. */
export const IdeaTestInputsSchema = z.object({
  problem: text(10, 1500, "The problem"),
  market: z.enum(["b2b", "b2c"], { message: "Pick B2B or B2C" }),
  pricing: Pricing,
  alternatives: z.array(Alternative).min(1, "Add at least one alternative or competitor").max(6, "Up to 6 alternatives")
    // Doing nothing is always the main competitor, so it is always counted.
    .transform((xs) => (xs.some((a) => a.kind === "do_nothing") ? xs : [...xs, DO_NOTHING])),
  features: z.array(text(1, 120, "Each feature")).max(10, "Up to 10 features").default([]),
  segments: z.array(text(1, 120, "Each segment")).max(6, "Up to 6 segments").default([]),
  personaCount: z.number().int().min(PANEL.min, `At least ${PANEL.min} personas`).max(PANEL.max, `Up to ${PANEL.max} personas`).default(PANEL.default),
  /** Discussion rounds in the shared protocol (each persona speaks once per round). */
  rounds: z.number().int().min(1, "At least 1 round").max(3, "Up to 3 rounds").default(2),
  /** Specific questions the interviews should ask, on top of the Idea test's own. */
  questions: z.array(text(1, 300, "Each question")).max(8, "Up to 8 questions").default([]),
  /** Product photos, packaging, landing page screenshots or a demo video from the research media store, seen and heard before the run. */
  media: z.array(z.uuid("Upload the file again")).max(5, "Up to 5 files").refine((xs) => new Set(xs).size === xs.length, "Each file once").default([]),
  horizonMonths: z.union(HORIZONS.map((h) => z.literal(h)) as [z.ZodLiteral<3>, z.ZodLiteral<6>, z.ZodLiteral<12>], { message: "Pick 3, 6 or 12 months" }).default(12),
}).strict().superRefine((v, ctx) => {
  if (v.market === "b2b" && v.personaCount % PANEL.b2bGroup !== 0)
    ctx.addIssue({ code: "custom", path: ["personaCount"], message: `For B2B, personas come in buying groups of 3, so use a multiple of 3 (like ${Math.round(v.personaCount / 3) * 3})` });
});

/** Validated Idea test inputs. */
export type IdeaTestInputs = z.output<typeof IdeaTestInputsSchema>;
/** Whether stored inputs are the Idea test's shape. */
export const isIdeaTestInputs = (i: unknown): i is IdeaTestInputs => !!i && typeof i === "object" && "pricing" in i && "market" in i;

const PER: Record<PricingModel, string> = {
  subscription_monthly: " a month", subscription_annual: " a year", one_time: " once", usage_based: "", per_seat: " per seat", freemium: " a month (paid plan)",
};
/** A price as a business reads it, e.g. "$99 a month". */
export function priceLabel(price: number, currency: string, model: PricingModel, unit?: string): string {
  let amount: string;
  try { amount = new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: Number.isInteger(price) ? 0 : 2 }).format(price); }
  catch { amount = `${price} ${currency}`; }
  return unit ? `${amount} ${unit}` : `${amount}${PER[model]}`;
}
