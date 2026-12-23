/**
 * The research module's shared shapes: the four research models, the run stages, what a business sends in, and the
 * standard ResearchResult every engine must return. One shape for all four models, so screens, the sales hand-off
 * (buyer profile) and the learning loop never care which engine ran.
 *
 * Engine names never appear here or in anything a business sees: a business picks a research model by its own name.
 * Which engine runs a model is decided server-side (engine.ts) and only shown in the super admin console.
 */
import { z } from "zod";
import { IdeaTestInputsSchema, isIdeaTestInputs, priceLabel, type IdeaTestInputs } from "./models/idea-test/inputs";
import { IdeaTestBlockSchema } from "./models/idea-test/result";

// ---------- Research models ----------

/**
 * idea_test replaced scenario_simulation on 2026-12-04 (the business-facing models are Ad, Idea, Reaction and Market).
 * Scenario simulation never ran in production, so nothing was migrated. ad_test added 2026-12-05.
 */
export const MODEL_TYPES = ["buyer_panel", "idea_test", "reaction", "market", "ad_test"] as const;
/** A research model's type. */
export type ModelType = (typeof MODEL_TYPES)[number];

/** What each model is called and does, in the words a business sees. */
export const MODEL_LABELS: Record<ModelType, { name: string; summary: string }> = {
  buyer_panel: { name: "Buyer panel", summary: "Simulated buyers react to your offer one by one, then discuss it as a group." },
  idea_test: { name: "Idea test", summary: "Simulated buyers decide whether to buy a new product or offer, at what price, and whether they'd stay." },
  reaction: { name: "Reaction", summary: "See how customers, staff, competitors, media and communities react to an announcement, and how opinion shifts over time." },
  market: { name: "Market", summary: "Compare 2 to 10 markets for your product and price, ranked with reasons and an entry plan for each." },
  ad_test: { name: "Ad test", summary: "Simulated buyers judge your ads one by one, then argue about them in small groups." },
};

// ---------- Status ----------

/** The working stages, in order. A model may skip stages it doesn't use, but never goes back. */
export const STAGES = ["building_personas", "individual_evaluation", "group_discussion", "adversarial_review", "interviews", "synthesising"] as const;
/** A running stage. */
export type Stage = (typeof STAGES)[number];

/**
 * The run protocol, the same for every engine (shared research layer): each persona judges alone first, then the group
 * discusses over several rounds, a critic challenges the leading conclusion, selected personas are interviewed, and the
 * engine synthesises the ResearchResult. building_personas is now done by the app while preparing, before approval.
 */
export const PROTOCOL = ["individual_evaluation", "group_discussion", "adversarial_review", "interviews", "synthesising"] as const;
/** A stage of the run protocol. */
export type ProtocolStage = (typeof PROTOCOL)[number];

/**
 * preparing: gathering evidence and drafting personas. awaiting_approval: the focus group waits for a person's approval;
 * nothing runs before that.
 * draft: created, not started. queued: waiting for the background job. complete, failed and cancelled are final.
 * draft and cancelled are the only additions to the requested list: an experiment exists before it is run, and a
 * person who stops a run should see "cancelled", not "failed".
 */
export const STATUSES = ["draft", "preparing", "awaiting_approval", "queued", ...STAGES, "complete", "failed", "cancelled"] as const;
/** An experiment's status. */
export type Status = (typeof STATUSES)[number];
/** Statuses an experiment never leaves. */
export const FINAL: readonly Status[] = ["complete", "failed", "cancelled"];
/** Statuses of a running experiment. */
export const ACTIVE: readonly Status[] = ["queued", ...STAGES];
/** Whether a status is final. */
export const isFinal = (s: Status) => FINAL.includes(s);
/** Whether a status means running. */
export const isActive = (s: Status) => ACTIVE.includes(s);
/** Position in the run, so a later report can never move an experiment backwards. */
export const statusOrder = (s: Status) => STATUSES.indexOf(s);

/** How each status is shown. */
export const STATUS_LABELS: Record<Status, string> = {
  draft: "Not started", preparing: "Gathering evidence and building personas", awaiting_approval: "Waiting for focus group approval", queued: "Queued", building_personas: "Building personas", individual_evaluation: "Individual evaluation",
  group_discussion: "Group discussion", adversarial_review: "Adversarial review", interviews: "Interviews", synthesising: "Synthesising",
  complete: "Complete", failed: "Failed", cancelled: "Cancelled",
};

/** An experiment's status as screens show it. */
export type ExperimentStatus = { status: Status; label: string; percent: number; error: string | null; updatedAt: Date };

// ---------- What a business sends in ----------

// Control characters (other than newline and tab) are stripped from everything a business or an engine writes.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F​-‏‪-‮⁦-⁩]/g;
const clean = (s: string) => s.replace(CONTROL, "").trim();
const text = (min: number, max: number, what: string) =>
  z.string().transform(clean).pipe(z.string().min(min, `${what} needs at least ${min} characters`).max(max, `${what} can be up to ${max} characters`));
const list = (max: number, len: number, what: string) => z.array(text(1, len, what)).max(max, `Up to ${max} ${what.toLowerCase()}`);

/** Validates the brief (20 to 4000 characters, cleaned). */
export const BriefSchema = text(20, 4000, "The brief");

/** Validates the audience. */
export const AudienceSchema = z.object({
  description: text(10, 1000, "The audience description"),
  industries: list(10, 80, "Industries").default([]),
  companySizes: list(6, 40, "Company sizes").default([]),
  locations: list(10, 80, "Locations").default([]),
  jobTitles: list(15, 80, "Job titles").default([]),
}).strict();

/** Validates the panel models' inputs. */
export const InputsSchema = z.object({
  /** What to compare: offers, prices, headlines or messages. Scores come back per option. */
  options: list(6, 300, "Options").default([]),
  /** Groups to compare. Scores come back per segment when there are no options. */
  segments: list(8, 120, "Segments").default([]),
  /** Specific questions the interviews should ask. */
  questions: list(8, 300, "Questions").default([]),
  personaCount: z.number().int().min(5, "At least 5 personas").max(200, "Up to 200 personas").default(20),
  rounds: z.number().int().min(1, "At least 1 round").max(5, "Up to 5 rounds").default(2),
}).strict();

/** A validated audience. */
export type Audience = z.output<typeof AudienceSchema>;
/** Validated panel inputs. */
export type Inputs = z.output<typeof InputsSchema>;

// ---------- Ad test inputs ----------

/** What an ad test optimises for. */
export const AD_GOALS = ["clicks", "sign_ups", "purchases"] as const;
/** An ad test goal. */
export type AdGoal = (typeof AD_GOALS)[number];
/** Ad formats an ad test accepts. Video and audio ads are uploaded files, seen and heard by the media service first. */
export const AD_FORMATS = ["image", "video_script", "text", "video", "audio"] as const;
/** The expert critique's criteria, in the order they are shown (weights in ad-test.ts CRITIQUE_WEIGHTS). */
export const AD_RUBRIC = ["hook", "relevance", "clarity", "offer", "trust", "differentiation", "cta", "execution"] as const;
/** One expert critique criterion. */
export type AdRubricKey = (typeof AD_RUBRIC)[number];
/** An ad format. */
export type AdFormat = (typeof AD_FORMATS)[number];
/** Most ads in one ad test. */
export const MAX_ADS = 20;

const optText = (max: number, what: string) => z.string().transform(clean).pipe(z.string().max(max, `${what} can be up to ${max} characters`))
  .transform((s) => s || undefined).optional();

/** Validates one ad. */
export const AdSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]{1,40}$/i, "Ad ids are letters, numbers, - and _"),
  name: text(1, 80, "The ad name"),
  format: z.enum(AD_FORMATS, { message: "Pick image, video, audio, video script or text" }),
  headline: optText(150, "A headline"),
  body: optText(1500, "Body copy"),
  offer: optText(300, "An offer"),
  cta: optText(60, "A call to action"),
  script: optText(4000, "A video script"),
  imageAssetId: z.uuid("Upload the image again").optional(),
  /** A video or sound file from the research media store (products/prove/research/media), for video and audio ads. */
  mediaAssetId: z.uuid("Upload the file again").optional(),
}).strict()
  .refine((a) => a.format !== "image" || !!a.imageAssetId, { message: "An image ad needs its image", path: ["imageAssetId"] })
  .refine((a) => a.format !== "video_script" || !!a.script, { message: "A video ad needs its script", path: ["script"] })
  .refine((a) => a.format !== "video" || !!a.mediaAssetId, { message: "A video ad needs its video", path: ["mediaAssetId"] })
  .refine((a) => a.format !== "audio" || !!a.mediaAssetId, { message: "An audio ad needs its sound file", path: ["mediaAssetId"] })
  .refine((a) => !a.mediaAssetId || a.format === "video" || a.format === "audio", { message: "Only video and audio ads take a video or sound file", path: ["mediaAssetId"] })
  .refine((a) => !a.imageAssetId || (a.format !== "video" && a.format !== "audio"), { message: "Video and audio ads don’t take an image", path: ["imageAssetId"] })
  .refine((a) => !!(a.headline || a.body || a.script || a.imageAssetId || a.mediaAssetId), { message: "Each ad needs a headline, body copy, a script, an image, a video or a sound file" });
/** A validated ad. */
export type Ad = z.output<typeof AdSchema>;

/** Validates the Ad test form. */
export const AdTestInputsSchema = z.object({
  goal: z.enum(AD_GOALS, { message: "Pick clicks, sign-ups or purchases" }),
  ads: z.array(AdSchema).min(2, "Add at least 2 ads").max(MAX_ADS, `Up to ${MAX_ADS} ads per experiment`)
    .refine((xs) => new Set(xs.map((a) => a.id.toLowerCase())).size === xs.length, "Each ad needs its own id"),
  brand: optText(1500, "Brand notes"),
  /** What competitors say in their own ads (context for differentiation). Competitor websites go in competitors. */
  competitorNotes: list(5, 600, "Competitor notes").default([]),
  segments: list(6, 120, "Segments").default([]),
  personaCount: z.number().int().min(10, "At least 10 personas").max(50, "Up to 50 personas").default(20),
  groupSize: z.number().int().min(4, "Groups of at least 4").max(6, "Groups of up to 6").default(5),
  rounds: z.number().int().min(1, "At least 1 round").max(3, "Up to 3 rounds").default(2),
  /** Specific questions the interviews should ask. */
  questions: list(8, 300, "Questions").default([]),
}).strict();
/** Validated Ad test inputs. */
export type AdTestInputs = z.output<typeof AdTestInputsSchema>;

// ---------- Reaction inputs ----------

/** Kinds of announcement the Reaction model tests. */
export const ANNOUNCEMENT_TYPES = ["launch", "price_rise", "pr_campaign", "crisis_statement", "policy", "other"] as const;
/** Stakeholder groups the Reaction model simulates. */
export const STAKEHOLDER_KINDS = ["customers", "employees", "competitors", "media", "communities", "investors", "partners", "other"] as const;
/** Channels an announcement can go out on. */
export const CHANNELS = ["press", "social", "email", "website", "in_store", "internal"] as const;
const WEIGHTS = ["low", "medium", "high"] as const;
/** Seed documents are the business's own text: capped per document and in total, and never logged, audited or sent in events. */
export const SEED_TOTAL_MAX = 60_000;

const uniqueBy = <T>(key: (x: T) => string) => (xs: T[]) => new Set(xs.map(key)).size === xs.length;

/** Validates the Reaction form. */
export const ReactionInputsSchema = z.object({
  announcementType: z.enum(ANNOUNCEMENT_TYPES, { message: "Pick what kind of announcement this is" }),
  channels: z.array(z.enum(CHANNELS)).min(1).max(4, "Up to 4 channels").refine(uniqueBy((c: string) => c), "Each channel once").default(["social"]),
  stakeholders: z.array(z.object({
    kind: z.enum(STAKEHOLDER_KINDS),
    label: text(1, 80, "The group name"),
    description: text(1, 400, "The group description").optional(),
    weight: z.enum(WEIGHTS).default("medium"),
  }).strict()).min(1, "Add at least one stakeholder group").max(6, "Up to 6 stakeholder groups")
    .refine(uniqueBy((g: { label: string }) => g.label.toLowerCase()), "Give each stakeholder group a different name"),
  seedDocuments: z.array(z.object({ title: text(1, 120, "The document title"), text: text(1, 20_000, "A seed document") }).strict())
    .max(5, "Up to 5 seed documents").default([])
    .refine((ds) => ds.reduce((n, d) => n + d.text.length, 0) <= SEED_TOTAL_MAX, `Seed documents can be up to ${SEED_TOTAL_MAX.toLocaleString("en-US")} characters in total`),
  competitors: z.array(z.object({ name: text(1, 80, "The competitor name"), note: text(1, 300, "The competitor note").optional() }).strict())
    .max(5, "Up to 5 competitors").default([]),
  questions: list(8, 300, "Questions").default([]),
  rounds: z.number().int().min(3, "At least 3 rounds").max(10, "Up to 10 rounds").default(5),
  personaCount: z.number().int().min(20, "At least 20 people").max(200, "Up to 200 people").default(60),
  /** The post's pictures, video or sound from the research media store, seen and heard before the run. */
  media: z.array(z.uuid("Upload the file again")).max(5, "Up to 5 files").refine(uniqueBy((x: string) => x), "Each file once").default([]),
}).strict();

// ---------- Market inputs ----------

/** Market granularity for the Market model. */
export const MARKET_KINDS = ["country", "state", "city"] as const;
/** How often a price is paid. */
export const PRICE_PERIODS = ["one_time", "monthly", "yearly"] as const;
const Currency = z.string().regex(/^[A-Z]{3}$/, "Use a three-letter currency code, like USD");

/** Validates the Market form. */
export const MarketInputsSchema = z.object({
  product: z.object({
    name: text(1, 80, "The product name"),
    category: text(1, 80, "The product category"),
    sells: z.enum(["b2b", "b2c"]),
    price: z.object({ amount: z.number().positive("The price must be more than 0").max(1_000_000), currency: Currency, period: z.enum(PRICE_PERIODS) }).strict(),
  }).strict(),
  markets: z.array(z.object({
    name: text(1, 80, "The market name"),
    kind: z.enum(MARKET_KINDS),
    countryCode: z.string().transform((c) => c.trim().toUpperCase()).pipe(z.string().regex(/^[A-Z]{2}$/, "Use the two-letter country code, like KE")),
  }).strict()).min(2, "Compare at least 2 markets").max(10, "Up to 10 markets")
    .refine(uniqueBy((m: { name: string; countryCode: string }) => `${m.name.toLowerCase()}|${m.countryCode}`), "Each market can only be listed once"),
  horizonMonths: z.union([z.literal(12), z.literal(24), z.literal(36)]).default(24),
  personaCount: z.number().int().min(20, "At least 20 people per market").max(100, "Up to 100 people per market").default(40),
}).strict();

/** Validated Reaction inputs. */
export type ReactionInputs = z.output<typeof ReactionInputsSchema>;
/** Validated Market inputs. */
export type MarketInputs = z.output<typeof MarketInputsSchema>;
/** Inputs as stored: the panel shape, or a model's own shape for models that have one (Idea test, Reaction, Market, Ad test). */
export type ExperimentInputs = Inputs | IdeaTestInputs | ReactionInputs | MarketInputs | AdTestInputs;
/** The Idea test's inputs and their check, re-exported so callers import research types from one place. */
export type { IdeaTestInputs };
export { isIdeaTestInputs };
/** Whether stored inputs are the Reaction model's shape. */
export const isReactionInputs = (i: unknown): i is ReactionInputs => !!i && typeof i === "object" && "stakeholders" in i && "announcementType" in i;
/** Whether stored inputs are the Ad test's shape. */
/** Every research media file an experiment's inputs use: video and audio ads, and the Idea and Reaction tests' files. */
export function mediaIdsOf(i: unknown): string[] {
  if (!i || typeof i !== "object") return [];
  const o = i as { ads?: { mediaAssetId?: unknown }[]; media?: unknown };
  const ads = Array.isArray(o.ads) ? o.ads.flatMap((a) => (typeof a?.mediaAssetId === "string" ? [a.mediaAssetId] : [])) : [];
  const own = Array.isArray(o.media) ? o.media.filter((x): x is string => typeof x === "string") : [];
  return [...new Set([...ads, ...own])];
}
/** True when stored inputs have the Ad test's shape. */
export const isAdTestInputs = (i: unknown): i is AdTestInputs => !!i && typeof i === "object" && "ads" in i && "goal" in i;
/** Whether stored inputs are the Market model's shape. */
export const isMarketInputs = (i: unknown): i is MarketInputs => !!i && typeof i === "object" && "markets" in i && "product" in i;
/** Market focus groups: one per market, named by the market (with its country code when two markets share a name). */
export function marketGroupNames(i: MarketInputs): string[] {
  return i.markets.map((m) => (i.markets.filter((x) => x.name.toLowerCase() === m.name.toLowerCase()).length > 1 ? `${m.name} (${m.countryCode})` : m.name));
}
/**
 * The panel-shaped view of any model's inputs, for the shared layer (evidence, personas, protocol, estimate). An Idea
 * test's tested prices are its options ("$99 a month"), so option scores and price findings line up across models.
 * Reaction's groups are its stakeholder groups; Market has one group per market, a panel per market, and one discussion
 * round per year of the horizon (1, 2 or 3), which fits the plans' round limits (adoption is still per quarter).
 * An Ad test's ads are its options: only ad names go in, never ad copy.
 */
export const panelView = (i: ExperimentInputs): Inputs => {
  if (isIdeaTestInputs(i)) {
    return { options: i.pricing.pricePoints.map((p) => priceLabel(p, i.pricing.currency, i.pricing.model, i.pricing.unit)), segments: i.segments,
      questions: i.questions, personaCount: i.personaCount, rounds: i.rounds };
  }
  if (isReactionInputs(i)) return { options: [], segments: i.stakeholders.map((g) => g.label), questions: i.questions, personaCount: i.personaCount, rounds: i.rounds };
  if (isAdTestInputs(i)) return { options: i.ads.map((a) => a.name), segments: i.segments, questions: i.questions, personaCount: i.personaCount, rounds: i.rounds };
  if (isMarketInputs(i)) return { options: [], segments: marketGroupNames(i), questions: [], personaCount: i.personaCount * i.markets.length, rounds: i.horizonMonths / 12 };
  return i;
};
/** How many personas the run uses, whichever input shape it has. */
export const panelSize = (i: ExperimentInputs): number => panelView(i).personaCount;

const Domain = z.string().transform((s) => clean(s).toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, ""))
  .pipe(z.string().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/, "Enter competitor websites like example.com").max(120));

const experimentCommon = {
  brief: BriefSchema,
  audience: AudienceSchema,
  /** Experiments that answer the same question across models share a study, so their findings are compared. */
  studyId: z.string().uuid("That study isn’t recognised").optional(),
  /** Competitor websites to gather news about as evidence. */
  competitors: z.array(Domain).max(5, "Up to 5 competitors").default([]),
};
type OwnInputsModel = "idea_test" | "reaction" | "market" | "ad_test";
const PANEL_MODELS = MODEL_TYPES.filter((m): m is Exclude<ModelType, OwnInputsModel> => m !== "idea_test" && m !== "reaction" && m !== "market" && m !== "ad_test");
const PanelExperiment = z.object({
  modelType: z.enum(PANEL_MODELS as [Exclude<ModelType, OwnInputsModel>, ...Exclude<ModelType, OwnInputsModel>[]]),
  inputs: InputsSchema.default(InputsSchema.parse({})),
  ...experimentCommon,
}).strict();
/** brief is the idea itself; audience is the target customer. */
const IdeaTestExperiment = z.object({ modelType: z.literal("idea_test"), inputs: IdeaTestInputsSchema, ...experimentCommon }).strict();
const AdTestExperiment = z.object({ modelType: z.literal("ad_test"), inputs: AdTestInputsSchema, ...experimentCommon }).strict();

/** brief is the announcement or action. */
const ReactionExperiment = z.object({ modelType: z.literal("reaction"), inputs: ReactionInputsSchema, ...experimentCommon }).strict();
const MarketExperiment = z.object({ modelType: z.literal("market"), inputs: MarketInputsSchema, ...experimentCommon }).strict();

/** Validates a new experiment for any model. */
export const CreateExperimentSchema = z.discriminatedUnion("modelType", [PanelExperiment, IdeaTestExperiment, ReactionExperiment, MarketExperiment, AdTestExperiment],
  { error: (i) => (i.code === "invalid_union" ? "Pick a research model" : undefined) });

/** The inputs schema for a model, for reading stored experiments back. */
export function inputsSchemaFor(m: ModelType) {
  return m === "reaction" ? ReactionInputsSchema : m === "market" ? MarketInputsSchema : m === "idea_test" ? IdeaTestInputsSchema : InputsSchema;
}

// ---------- The standard ResearchResult ----------

const Level = z.enum(["low", "medium", "high"]);
const Short = (max: number) => z.string().transform(clean).pipe(z.string().min(1).max(max));
/** Only plain web links: an engine can't slip a javascript: or data: link onto a page. */
const WebLink = z.string().max(2000).refine((u) => { try { const x = new URL(u); return x.protocol === "https:" || x.protocol === "http:"; } catch { return false; } },
  "Evidence links must be http or https");

/** Evidence ids an item rests on (E1, E2...). Checked against the evidence the app gathered; unknown ids are dropped. */
const Cites = z.array(z.string().regex(/^E[0-9]{1,3}$/)).max(10).default([]);
/** Set by the app after checking citations: an item with no valid citation is labelled simulated opinion. */
const Basis = z.enum(["evidence", "simulated_opinion"]).optional();
/** How a finding's basis is shown. */
export const BASIS_LABELS = { evidence: "Backed by evidence", simulated_opinion: "Simulated opinion" } as const;

/** Ranked lists come back best first, numbered 1, 2, 3... with no gaps. */
const ranked = <T extends { rank: number }>(items: T[]) => items.every((x, i) => x.rank === i + 1);

/** Stances a persona can take. */
export const STANCE_VALUES = ["strong_yes", "yes", "neutral", "no", "strong_no"] as const;
/** A persona's stance. */
export type Stance = (typeof STANCE_VALUES)[number];
const StanceEnum = z.enum(STANCE_VALUES);

const Persona = z.object({
  personaId: Short(60),
  summary: Short(400),
  firstReaction: Short(600),
  finalStance: StanceEnum,
  finalPosition: Short(600),
  quote: Short(400),
  objections: z.array(Short(200)).max(8),
  // Optional, for the results page (added after PR 31; older results simply don't have them).
  /** Which audience segment this persona stands for. */
  segment: Short(120).optional(),
  /** Stance before any group discussion. */
  initialStance: StanceEnum.optional(),
  /** The persona's full reasoning, as plain text. */
  reasoning: Short(4000).optional(),
  /** The interview, question by question. */
  interview: z.array(z.object({ question: Short(300), answer: Short(1500) })).max(12).optional(),
});

/** The levers desired-outcome mode can pull. */
export const LEVERS = ["message", "offer", "price", "feature", "audience", "timing"] as const;
/** Something that can be changed between rounds. */
export type Lever = (typeof LEVERS)[number];
const StanceCounts = z.object(Object.fromEntries(STANCE_VALUES.map((s) => [s, z.number().int().min(0)])) as Record<Stance, z.ZodNumber>);

const Theme = z.object({
  rank: z.number().int().min(1),
  label: Short(120),
  detail: Short(600),
  /** Share of personas who raised it, 0 to 1. */
  frequency: z.number().min(0).max(1),
  severity: Level,
  evidenceIds: Cites,
  basis: Basis,
});

// ---------- The Ad test block (only on ad_test results) ----------

const Score = z.number().min(0).max(100);
/** What an ad is scored on. */
export const AD_DIMENSIONS = ["attention", "emotion", "trust", "intent", "memorability", "differentiation"] as const;
/** An ad scoring dimension. */
export type AdDimension = (typeof AD_DIMENSIONS)[number];

const Rewrite = z.object({
  ofAdId: Short(40),
  headline: Short(150).optional(),
  body: Short(1500).optional(),
  cta: Short(60).optional(),
  offer: Short(300).optional(),
  script: Short(4000).optional(),
  whatChanged: z.array(Short(200)).min(1).max(5),
});
/** A suggested rewrite of an ad. */
export type AdRewrite = z.output<typeof Rewrite>;

/** A citation the critic may make: a time ("0:03"), speech ("said 0:05"), a measured problem or a part of the ad's text. */
export const CRITIQUE_EVIDENCE = /^(?:(?:said )?\d{1,2}:\d{2}|measured:[a-z_]{2,40}|headline|body|offer|cta|script)$/;

/** The expert critique of one ad. */
export const AdCritiqueSchema = z.object({
  score: Score,
  criteria: z.array(z.object({
    key: z.enum(AD_RUBRIC), score: z.number().int().min(0).max(5), why: Short(200),
    evidence: z.array(z.string().regex(CRITIQUE_EVIDENCE)).max(4),
  })).length(AD_RUBRIC.length).refine((xs) => xs.every((x, i) => x.key === AD_RUBRIC[i]), "Criteria in rubric order"),
  topFixes: z.array(Short(200)).max(3),
});
/** A validated expert critique. */
export type AdCritique = z.output<typeof AdCritiqueSchema>;

/** Where people stopped watching or listening, and the ad's first-3-seconds, sound-off and brand facts. */
export const AdMediaFeedbackSchema = z.object({
  kind: z.enum(["video", "audio"]),
  durationSeconds: z.number().min(0).max(600).nullable(),
  /** Share of personas the first 3 seconds held. */
  hookHold: z.number().min(0).max(1),
  /** Makes sense with the sound off, 0-100 (video with sound only). */
  soundOff: Score.nullable(),
  /** Voice matches the pictures, 0-100 (video with sound only). */
  voiceMatch: Score.nullable(),
  /** Median second the brand was recognised, and the share who recognised it at all. */
  brandAt: z.number().min(0).max(600).nullable(),
  brandShare: z.number().min(0).max(1),
  watchedThrough: z.number().min(0).max(1),
  moments: z.array(z.object({
    at: z.number().min(0).max(600), range: Short(20), stopped: z.number().min(0).max(1),
    reasons: z.array(Short(120)).max(3), seen: z.string().max(200), said: z.string().max(200),
  })).max(5),
  coverage: z.enum(["complete", "partial"]),
});
/** Validated timestamp feedback. */
export type AdMediaFeedback = z.output<typeof AdMediaFeedbackSchema>;

/** The Ad test's own section of a result. */
export const AdTestBlockSchema = z.object({
  goal: z.enum(AD_GOALS),
  ads: z.array(z.object({
    rank: z.number().int().min(1),
    adId: Short(40),
    name: Short(80),
    overall: Score,
    dimensions: z.object({ attention: Score, emotion: Score, trust: Score, intent: Score, memorability: Score, differentiation: Score,
      /** Share of personas who gave a reason to reject it, 0 to 1. */
      objectionRate: z.number().min(0).max(1) }),
    strengths: z.array(Short(200)).max(5),
    weaknesses: z.array(Short(200)).max(5),
    topObjections: z.array(Short(200)).max(5),
    movedInDiscussion: z.enum(["up", "down", "none"]),
    /** The expert critique (0-5 per criterion, weighted to 0-100), kept apart from the simulated audience's scores. */
    critique: AdCritiqueSchema.optional(),
    /** Timestamp feedback for a video or audio ad. */
    media: AdMediaFeedbackSchema.optional(),
  })).min(2).max(MAX_ADS).refine(ranked, "Ads must be ranked 1, 2, 3..."),
  segmentDifferences: z.array(z.object({ segment: Short(120), bestAdId: Short(40), worstAdId: Short(40), note: Short(400) })).max(8),
  rewrites: z.array(Rewrite).max(3),
  shortlist: z.array(z.object({
    adId: Short(40).optional(),
    rewriteOf: Short(40).optional(),
    why: Short(400),
    hypothesis: Short(400),
    successMetric: Short(200),
  }).refine((x) => !!x.adId !== !!x.rewriteOf, "Each shortlist entry is either an ad or a rewrite")).min(2).max(3),
}).superRefine((b, ctx) => {
  const ids = new Set(b.ads.map((a) => a.adId));
  const rewritten = new Set(b.rewrites.map((r) => r.ofAdId));
  if (ids.size !== b.ads.length) ctx.addIssue({ code: "custom", message: "Each ad appears once", path: ["ads"] });
  b.rewrites.forEach((r, i) => { if (!ids.has(r.ofAdId)) ctx.addIssue({ code: "custom", message: "Rewrite of an unknown ad", path: ["rewrites", i] }); });
  b.segmentDifferences.forEach((s, i) => { if (!ids.has(s.bestAdId) || !ids.has(s.worstAdId)) ctx.addIssue({ code: "custom", message: "Segment note names an unknown ad", path: ["segmentDifferences", i] }); });
  b.shortlist.forEach((s, i) => {
    if (s.adId && !ids.has(s.adId)) ctx.addIssue({ code: "custom", message: "Shortlist names an unknown ad", path: ["shortlist", i] });
    if (s.rewriteOf && !rewritten.has(s.rewriteOf)) ctx.addIssue({ code: "custom", message: "Shortlist names a missing rewrite", path: ["shortlist", i] });
  });
});
/** A validated Ad test section. */
export type AdTestBlock = z.output<typeof AdTestBlockSchema>;

const Sentiment = z.number().min(-100).max(100);
const Pct = z.number().min(0).max(100);

/** The Reaction model's own section of a result. */
export const ReactionBlockSchema = z.object({
  announcementType: z.enum(ANNOUNCEMENT_TYPES),
  riskLevel: z.enum(["low", "medium", "high", "critical"]),
  riskReasons: z.array(Short(300)).min(1).max(5),
  groups: z.array(z.object({
    label: Short(80),
    kind: z.enum(STAKEHOLDER_KINDS),
    startSentiment: Sentiment,
    endSentiment: Sentiment,
    shares: z.object({ positive: z.number().min(0).max(1), neutral: z.number().min(0).max(1), negative: z.number().min(0).max(1) })
      .refine((x) => Math.abs(x.positive + x.neutral + x.negative - 1) <= 0.01, "Shares must add up to 1"),
    summary: Short(600),
    topConcerns: z.array(Short(200)).max(5),
    likelyActions: z.array(Short(200)).max(5),
  }).strict()).min(1).max(6),
  /** Round 0 is everyone's first reaction alone; then one point per round of spread. */
  timeline: z.array(z.object({
    round: z.number().int().min(0),
    label: Short(40),
    sentiment: Sentiment,
    groups: z.array(z.object({ group: Short(80), sentiment: Sentiment }).strict()).max(6),
    volume: Pct,
    event: Short(300),
  }).strict()).min(2).max(11).refine((t) => t.every((p, i) => p.round === i), "Timeline rounds must run 0, 1, 2..."),
  narratives: z.array(z.object({
    rank: z.number().int().min(1), label: Short(120), detail: Short(600), originGroup: Short(80), reach: z.number().min(0).max(1),
    sentiment: Sentiment, trend: z.enum(["rising", "steady", "fading"]), exampleQuote: Short(400),
  }).strict()).max(8).refine(ranked, "Narratives must be ranked 1, 2, 3..."),
  /** Simulated people, described by role. There is deliberately no name field. */
  influencers: z.array(z.object({
    rank: z.number().int().min(1), group: Short(80), role: Short(200), influence: Pct, stance: z.enum(["positive", "neutral", "negative"]), why: Short(400),
  }).strict()).max(8).refine(ranked, "Influencers must be ranked 1, 2, 3..."),
  backlash: z.object({ level: z.enum(["low", "medium", "high", "critical"]), triggers: z.array(Short(200)).max(5), earlyWarningSigns: z.array(Short(200)).max(5) }).strict(),
  competitorResponses: z.array(z.object({ competitor: Short(80), move: Short(300), likelihood: Level, counter: Short(300) }).strict()).max(5),
  messaging: z.array(z.object({ rank: z.number().int().min(1), group: Short(80), message: Short(400), why: Short(400), avoid: z.array(Short(100)).max(5) }).strict())
    .max(6).refine(ranked, "Messages must be ranked 1, 2, 3..."),
}).strict();

/** What a Market score is based on. */
export const BASES = ["figure", "simulation", "ai_judgement"] as const;
/** An evidence id (E1, E2...) as the app numbers the gathered evidence. */
const Ref = z.string().regex(/^E[0-9]{1,3}$/);
const MarketBasis = z.enum(BASES);
/** Dimensions a market is scored on. */
export const DIMENSIONS = ["purchasing", "affordability", "culturalFit", "techReadiness", "distribution", "regulation", "growth"] as const;
const Dim = z.object({ score: Pct, basis: MarketBasis }).strict();

/** The Market model's own section of a result. */
export const MarketBlockSchema = z.object({
  horizonMonths: z.union([z.literal(12), z.literal(24), z.literal(36)]),
  price: z.object({ amount: z.number().positive(), currency: z.string().regex(/^[A-Z]{3}$/), period: z.enum(PRICE_PERIODS), yearlyUsd: z.number().min(0).nullable() }).strict(),
  markets: z.array(z.object({
    rank: z.number().int().min(1),
    name: Short(80),
    kind: z.enum(MARKET_KINDS),
    countryCode: z.string().regex(/^[A-Z]{2}$/),
    score: Pct,
    verdict: z.enum(["enter_now", "enter_later", "avoid"]),
    reasons: z.array(z.object({ text: Short(400), basis: MarketBasis, evidenceId: Ref.optional() }).strict()).min(1).max(6)
      .refine((rs) => rs.every((x) => x.basis !== "figure" || !!x.evidenceId), "A reason based on a figure must name its source"),
    dimensions: z.object(Object.fromEntries(DIMENSIONS.map((d) => [d, Dim])) as Record<(typeof DIMENSIONS)[number], typeof Dim>).strict(),
    adoption: z.array(z.object({ month: z.number().int().min(0).max(36), percent: Pct }).strict()).max(13),
    entryStrategy: z.object({
      mode: z.enum(["direct", "partner", "distributor", "online_only", "pilot_city"]),
      firstSteps: z.array(Short(200)).max(5), channels: z.array(Short(80)).max(5), pricingAdvice: Short(300),
    }).strict(),
    prioritySegments: z.array(z.object({ segment: Short(120), why: Short(300) }).strict()).max(3),
    localisation: z.array(z.object({ area: z.enum(["language", "payments", "pricing", "product", "support", "legal", "marketing"]), need: Short(300) }).strict()).max(6),
    economicRisks: z.array(z.object({ risk: Short(200), level: Level, basis: MarketBasis }).strict()).max(5),
    figures: z.array(z.object({
      indicator: Short(40), label: Short(80), value: z.number(), unit: Short(40), year: z.number().int().min(1960).max(2100), evidenceId: Ref, countryLevel: z.boolean(),
    }).strict()).max(12),
  }).strict()).min(2).max(10).refine(ranked, "Markets must be ranked 1, 2, 3..."),
  crossMarketNotes: z.array(Short(400)).max(3),
}).strict();

/** The research result contract every engine's answer must pass before it is stored. */
export const ResearchResultSchema = z.object({
  /** One sentence. */
  verdict: Short(300).refine((v) => (v.match(/[.!?](\s|$)/g) ?? []).length <= 1, "The verdict must be one sentence"),
  confidence: z.object({ level: Level, reasons: z.array(Short(300)).min(1).max(5), evidenceIds: Cites, basis: Basis }),
  scores: z.array(z.object({
    kind: z.enum(["option", "segment"]),
    label: Short(300),
    /** 0 to 100. */
    score: z.number().min(0).max(100),
    /** How many personas scored it. */
    n: z.number().int().min(0),
  })).min(1).max(20),
  personaReactions: z.array(Persona).min(1).max(50),
  themes: z.array(Theme).max(15).refine(ranked, "Themes must be ranked 1, 2, 3..."),
  objections: z.array(Theme).max(15).refine(ranked, "Objections must be ranked 1, 2, 3..."),
  segments: z.object({
    best: z.array(z.object({ segment: Short(120), score: z.number().min(0).max(100), why: Short(400), evidenceIds: Cites, basis: Basis })).min(1).max(5),
    worst: z.array(z.object({ segment: Short(120), score: z.number().min(0).max(100), why: Short(400), evidenceIds: Cites, basis: Basis })).min(1).max(5),
  }),
  recommendations: z.array(z.object({
    rank: z.number().int().min(1),
    change: Short(300),
    why: Short(600),
    expectedImpact: Level,
    /** Which lever the change pulls (optional; desired-outcome mode only proposes changes that have one). */
    lever: z.enum(LEVERS).optional(),
    /** The concrete new wording, offer or value to try, when the change is specific enough to test as is. */
    proposal: Short(600).optional(),
    evidenceIds: Cites,
    basis: Basis,
  })).min(1).max(10).refine(ranked, "Recommendations must be ranked 1, 2, 3..."),
  /**
   * How opinion moved: stance counts per round, first round first (optional). The Social reaction model sends every
   * round; the others send "Before discussion" and "After discussion".
   */
  opinionShift: z.array(z.object({ round: z.number().int().min(0).max(100), label: Short(60), counts: StanceCounts })).min(2).max(20)
    .refine((xs) => xs.every((x, i) => i === 0 || x.round > xs[i - 1].round), "Opinion rounds must be in order").optional(),
  suggestedTests: z.array(z.object({
    name: Short(120),
    method: z.enum(["landing_page", "cold_email", "ad", "call_script", "pricing_page", "survey", "interview", "other"]),
    hypothesis: Short(400),
    successMetric: Short(200),
    effort: Level,
  })).min(1).max(8),
  /** Who sales should go after (feeds prospect search). Plain words, mapped onto search filters by the sales module. */
  buyerProfile: z.object({
    industries: z.array(Short(80)).max(10),
    companySize: z.object({ minEmployees: z.number().int().min(1), maxEmployees: z.number().int().min(1).nullable(), label: Short(40) })
      .refine((s) => s.maxEmployees === null || s.maxEmployees >= s.minEmployees, "Company size range is the wrong way round"),
    locations: z.array(Short(80)).max(10),
    jobTitles: z.array(Short(80)).min(1).max(15),
    signals: z.array(z.object({ kind: z.enum(["hiring", "expanding", "website", "tech", "funding", "other"]), detail: Short(200) })).max(10),
  }).nullable(),
  evidence: z.array(z.object({
    id: Short(20),
    title: Short(200),
    url: WebLink.nullable(),
    kind: z.enum(["web", "document", "dataset", "business_data", "simulation"]),
    /** Filled in by the app from the evidence it gathered (engines can't set links or dates the app didn't find). */
    publishedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    retrievedAt: z.string().max(40).nullable().optional(),
  })).min(1).max(60).refine(uniqueBy((e: { id: string }) => e.id), "Evidence ids must be unique"),
  /**
   * Comparable findings for cross-model validation (optional; the app also derives them from segments, scores and
   * objections). value is 0 to 100.
   */
  findings: z.array(z.object({
    dimension: z.enum(["segment_fit", "option_score", "top_objection", "price_acceptance", "purchase_intent"]),
    subject: Short(300),
    value: z.number().min(0).max(100),
    evidenceIds: Cites,
  })).max(30).default([]),
  runMetadata: z.object({
    modelType: z.enum(MODEL_TYPES),
    /** Server and super admin only: removed from what a business sees (businessView). */
    engine: Short(40),
    engineCommit: Short(64),
    llmModel: Short(80),
    personaCount: z.number().int().min(1).max(10_000),
    rounds: z.number().int().min(1).max(100),
    tokens: z.object({ prompt: z.number().int().min(0), completion: z.number().int().min(0), total: z.number().int().min(0) })
      .refine((t) => t.total === t.prompt + t.completion, "Token total must add up"),
    cost: z.object({ amountCents: z.number().int().min(0), currency: z.string().regex(/^[A-Z]{3}$/) }),
    durationMs: z.number().int().min(0),
  }),
  /** The Idea test's own section. Required for an Idea test, absent for every other model. */
  ideaTest: IdeaTestBlockSchema.optional(),
  /** Ad test only: ranked ads, segment differences, rewrites of the top ads and the real-world test shortlist. */
  adTest: AdTestBlockSchema.optional(),
  /** Reaction only: how each stakeholder group reacts and how opinion moves. */
  reaction: ReactionBlockSchema.optional(),
  /** Market only: the markets ranked, with an entry plan for each. */
  market: MarketBlockSchema.optional(),
}).superRefine((r, ctx) => {
  const m = r.runMetadata.modelType;
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
  const idea = m === "idea_test";
  if (idea && !r.ideaTest) issue(["ideaTest"], "An Idea test needs its Idea test section");
  if (!idea && r.ideaTest) issue(["ideaTest"], "Only an Idea test has an Idea test section");
  if ((m === "reaction") !== !!r.reaction) issue(["reaction"], m === "reaction" ? "A reaction result needs its reaction section" : "Only a reaction result has a reaction section");
  if ((m === "market") !== !!r.market) issue(["market"], m === "market" ? "A market result needs its market section" : "Only a market result has a market section");
  // Reaction finds no buyers; Market has none for consumer products or when no job titles were given. Nothing is invented.
  // Market citations are checked against the gathered evidence after the run (traceMarket), like every other citation.
  if (m === "reaction" && r.buyerProfile !== null) issue(["buyerProfile"], "A reaction result has no buyer profile");
  if (m !== "reaction" && m !== "market" && r.buyerProfile === null) issue(["buyerProfile"], "This result needs a buyer profile");
  if (r.reaction && r.reaction.timeline.length !== r.runMetadata.rounds + 1) issue(["reaction", "timeline"], "The timeline needs one point per round, plus the first reactions");
  if ((m === "ad_test") !== !!r.adTest) issue(["adTest"], r.adTest ? "Only an Ad test result has an ad block" : "An Ad test result needs its ad block");
});

/** A validated research result. */
export type ResearchResult = z.output<typeof ResearchResultSchema>;
/** A research result before validation. */
export type ResearchResultInput = z.input<typeof ResearchResultSchema>;

/** Checks an engine's answer. Engines are outside our trust boundary, so every result is checked before it is stored. */
export function validateResult(raw: unknown): { ok: true; result: ResearchResult } | { ok: false; issues: string[] } {
  const r = ResearchResultSchema.safeParse(raw);
  if (r.success) return { ok: true, result: r.data };
  return { ok: false, issues: r.error.issues.slice(0, 10).map((i) => `${i.path.join(".") || "result"}: ${i.message}`) };
}

/**
 * What a business sees: the same result without the engine, its commit, the LLM model or the platform's own cost
 * (rule 4: provider names only in the super admin console; a business pays in credits, not our cost price).
 */
export type BusinessResult = Omit<ResearchResult, "runMetadata"> & { runMetadata: Omit<ResearchResult["runMetadata"], "engine" | "engineCommit" | "llmModel" | "cost"> };
/** The parts of a result a business sees (engine details removed). */
export function businessView(r: ResearchResult): BusinessResult {
  const m = r.runMetadata;
  return { ...r, runMetadata: { modelType: m.modelType, personaCount: m.personaCount, rounds: m.rounds, tokens: m.tokens, durationMs: m.durationMs } };
}

// ---------- The shared research layer: personas, evidence, the run plan and the protocol transcript ----------

const Words = (max: number, len: number) => z.array(Short(len)).max(max);
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Where a persona detail comes from: a gathered source, the business's own data, real customer words, or a person. */
export const PersonaEvidenceSchema = z.object({
  title: Short(300),
  url: WebLink.nullable(),
  publishedAt: Day.nullable(),
  kind: z.enum(["web", "document", "dataset", "business_data", "customer_words", "added_by_person"]),
  note: Short(300).optional(),
});
/** The evidence a persona rests on. */
export type PersonaEvidence = z.output<typeof PersonaEvidenceSchema>;

/** The profile fields research practice adds to a persona (finding IND-014), in the order they are shown. */
export const PERSONA_PROFILE_FIELDS = ["buyingRole", "trigger", "criteria", "currentSolution", "channels"] as const;
/** A text that may be empty (a profile field nobody filled in yet). */
const Opt = (max: number) => z.string().transform(clean).pipe(z.string().max(max));
/**
 * Who the persona is in the buying decision and how they buy: their part (decides, uses, influences, doubts), what sets
 * them looking, how they judge options, what they use today and where they find out. `assumed` names the fields that
 * were guessed rather than taken from the business or from data, so the screen can say so and nobody mistakes a guess
 * for a finding. Defaults to empty, so personas stored before this field read unchanged.
 */
export const PersonaProfileSchema = z.object({
  buyingRole: z.enum(["decides", "uses", "influences", "doubts", ""]).default(""),
  trigger: Opt(200).default(""),
  criteria: Words(5, 120).default(() => []),
  currentSolution: Opt(200).default(""),
  channels: Words(5, 80).default(() => []),
  assumed: z.array(z.enum(PERSONA_PROFILE_FIELDS)).max(PERSONA_PROFILE_FIELDS.length).default(() => []),
}).strict();
/** A persona's profile. */
export type PersonaProfile = z.output<typeof PersonaProfileSchema>;
/** How each profile field and buying role is shown to the business. */
export const PROFILE_LABEL: Record<(typeof PERSONA_PROFILE_FIELDS)[number], string> = {
  buyingRole: "Part in the decision", trigger: "What sets them looking", criteria: "How they judge options", currentSolution: "What they use today", channels: "Where they find out",
};
/** Plain words for each part a persona plays in the buying decision. */
export const BUYING_ROLE_LABEL: Record<Exclude<PersonaProfile["buyingRole"], "">, string> = { decides: "Decides", uses: "Uses it", influences: "Influences", doubts: "Likely to say no" };
/** The profile of a persona nobody has profiled yet. */
export const EMPTY_PROFILE: PersonaProfile = { buyingRole: "", trigger: "", criteria: [], currentSolution: "", channels: [], assumed: [] };

/** The fields of a persona a person can edit or add. Same limits for people and for the builder. */
export const PersonaFieldsSchema = z.object({
  segment: Short(120),
  label: Short(120),
  role: Short(120),
  demographics: z.object({ ageBand: Short(40), location: Short(80), companySize: Short(40), industry: Short(80) }).strict(),
  income: Short(80),
  needs: Words(8, 200),
  habits: Words(8, 200),
  objections: Words(8, 200),
  // A fresh object each time: a shared default would let one persona's edit leak into another's.
  profile: PersonaProfileSchema.default(() => ({ ...EMPTY_PROFILE, criteria: [], channels: [], assumed: [] })),
}).strict();
/** Persona fields a person can edit. */
export type PersonaFields = z.output<typeof PersonaFieldsSchema>;
/** A stored persona. */
export type Persona = PersonaFields & {
  id: string; evidence: PersonaEvidence[]; origin: "built" | "edited" | "added"; status: "active" | "archived"; groundingVersion: number;
  createdAt: Date; updatedAt: Date;
};

/**
 * One persona as an engine receives it. key (P01, P02...) is the only id an engine sees, and the only speaker id a
 * transcript may use for a persona; evidenceRefs point at the run's evidence (E1, E2...).
 */
export const PersonaRecordSchema = PersonaFieldsSchema.extend({
  // Optional here: focus groups approved before the profile existed are sent without one, and engines ignore it if absent.
  profile: PersonaProfileSchema.optional(),
  key: z.string().regex(/^P[0-9]{2,3}$/),
  evidenceRefs: z.array(z.string().regex(/^E[0-9]{1,3}$/)).max(20),
});
/** A persona as sent to an engine. */
export type PersonaRecord = z.output<typeof PersonaRecordSchema>;

/** One evidence item as the engine sees it: no links, only what the item says and when. */
export type EvidenceBrief = { ref: string; title: string; snippet: string; kind: "web" | "document" | "dataset" | "business_data"; publishedAt: string | null };

/** Everything an engine needs to run the protocol for one experiment. The persona list is the approved snapshot. */
export type RunPlan = {
  tenantId: string;
  modelType: ModelType;
  brief: string;
  audience: Audience;
  /** As the business entered them: the panel shape, or the model's own (Idea test). panelView() gives the panel shape. */
  inputs: ExperimentInputs;
  focusGroup: { groups: { name: string; count: number }[]; personas: PersonaRecord[] };
  evidence: EvidenceBrief[];
  /** What real customers said (from the Learning module), per segment. */
  grounding: { segment: string; phrases: { text: string; category: string; share: number }[] }[];
  protocol: { stages: readonly ProtocolStage[]; rounds: number; interviews: number; questions: string[] };
  /** The engine must stop at this many tokens: it is the estimate the business accepted. */
  limits: { maxTokens: number };
  /** Market only: the public figures the app holds for each market, and the price in US dollars a year. */
  market?: MarketContext;
};

/** Figures per market as the engine sees them; evidenceId is the market's World Bank evidence item, when there is one. */
export type MarketContext = {
  yearlyUsd: number | null;
  markets: { name: string; countryCode: string; evidenceId: string | null; affordability: number | null; figures: { indicator: string; label: string; value: number; unit: string; year: number }[] }[];
};

/**
 * What happened in each protocol stage, returned with the result. Speakers are persona keys, "critic" (adversarial
 * review) or "moderator". The app checks it follows the protocol before the result is accepted.
 */
export const TranscriptSchema = z.object({
  stages: z.array(z.object({
    stage: z.enum(PROTOCOL),
    entries: z.array(z.object({
      speaker: z.string().regex(/^(P[0-9]{2,3}|critic|moderator)$/),
      round: z.number().int().min(1).max(10).optional(),
      text: Short(2000),
      cites: z.array(z.string().regex(/^E[0-9]{1,3}$/)).max(10).default([]),
    })).max(2000),
  })).min(1).max(10),
});
/** A validated run transcript. */
export type Transcript = z.output<typeof TranscriptSchema>;
/** A transcript before validation. */
export type TranscriptInput = z.input<typeof TranscriptSchema>;
