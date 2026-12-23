/**
 * The words the agents module (Run) is built from: autonomy levels, action classes, data sensitivity, channels and the
 * limits a business sets. Everything here is plain data and checks, so the rest of the module and its tests share one
 * vocabulary. Nothing in this file touches the database.
 */

import { z } from "zod";

/**
 * How much an agent may do alone, per action (docs/agentic-workforce-blueprint.md section 4):
 * 0 Observe, 1 Recommend, 2 Draft, 3 Act within limits, 4 Coordinate.
 */
export const LEVELS = [0, 1, 2, 3, 4] as const;
/** One autonomy level. */
export type Level = (typeof LEVELS)[number];
/** How screens name each level. */
export const LEVEL_NAMES: Record<Level, string> = { 0: "Observe", 1: "Recommend", 2: "Draft", 3: "Act within limits", 4: "Coordinate" };
/** Whether a number is a valid level. */
export const isLevel = (n: unknown): n is Level => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 4;

/**
 * What kind of thing an action does. The class decides the highest level it can ever reach: money movement, legal advice,
 * clinical judgement and hiring decisions never go above Recommend (CAPPED_CLASSES).
 */
export const ACTION_CLASSES = ["read", "report", "message", "booking", "record_update", "money", "legal", "clinical", "hiring"] as const;
/** One action class. */
export type ActionClass = (typeof ACTION_CLASSES)[number];
/** Classes that never go above Recommend, whatever anyone sets. */
export const CAPPED_CLASSES: readonly ActionClass[] = ["money", "legal", "clinical", "hiring"];

/**
 * How sensitive a piece of data is. Health and legal data may only go to an outside provider with a signed BAA, or to a
 * model the platform hosts itself in the US (./policy.ts). Personal data goes to an outside model only after masking.
 */
export const SENSITIVITIES = ["public", "internal", "personal", "financial", "health", "legal"] as const;
/** One sensitivity class. */
export type Sensitivity = (typeof SENSITIVITIES)[number];
/** Classes that need a BAA (or US self-hosting) before they leave the platform. */
export const PROTECTED_CLASSES: readonly Sensitivity[] = ["health", "legal"];

/** Where an agent works. "system" is the business's own software (practice system, CRM, accounting). */
export const CHANNELS = ["phone", "sms", "whatsapp", "email", "chat", "calendar", "system"] as const;
/** One channel. */
export type Channel = (typeof CHANNELS)[number];
/** Channels where an outbound message to a person needs their express consent first (TCPA for calls and texts). */
export const CONSENT_CHANNELS: readonly Channel[] = ["phone", "sms", "whatsapp"];
/** Channels whose outbound messages fall under calling hours in the recipient's time zone. */
export const QUIET_HOUR_CHANNELS: readonly Channel[] = ["phone", "sms", "whatsapp"];

/** How risky a skill or action is. High-risk work always goes to a person (./orchestrator.ts). */
export const RISKS = ["low", "medium", "high"] as const;
/** One risk level. */
export type Risk = (typeof RISKS)[number];

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const tz = z.string().min(1).max(64).refine((s) => { try { new Intl.DateTimeFormat("en-US", { timeZone: s }); return true; } catch { return false; } }, "Choose a real time zone");

/**
 * The limits a business sets for an agent. The defaults are the strictest: no money, no discounts, no channels and no
 * working hours until the owner says so, so a new agent can only observe and recommend.
 */
export const Limits = z.object({
  /** When the agent may act alone, in the business's own time zone. Null = never alone. Days: 0 Sunday … 6 Saturday. */
  hours: z.object({
    start: z.string().regex(HHMM, "Use a time like 08:00"),
    end: z.string().regex(HHMM, "Use a time like 20:00"),
    timeZone: tz,
    days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  }).refine((h) => h.start < h.end, "The end time must be after the start time").nullable().default(null),
  /** The most money (in cents) one action may involve without a person. Money actions are capped at Recommend anyway. */
  maxMoneyCents: z.number().int().min(0).max(10_000_000).default(0),
  /** The biggest discount (percent) the agent may offer. 0 = never offer discounts. */
  maxDiscountPct: z.number().min(0).max(100).default(0),
  /** Channels the agent may use alone. Anything else goes to a person first. */
  channels: z.array(z.enum(CHANNELS)).max(CHANNELS.length).default([]),
  /** Countries (ISO 3166 alpha-2) the agent may contact people in. US only at launch. */
  countries: z.array(z.string().regex(/^[A-Z]{2}$/)).min(1).max(50).default(["US"]),
}).strict();
/** A business's limits for one agent, after defaults. */
export type Limits = z.infer<typeof Limits>;
/** The strictest limits: what a newly hired agent gets. */
export const DEFAULT_LIMITS: Limits = Limits.parse({});

/** Where a piece of data is going: staying inside the platform, or to an outside model or vendor. */
export type Destination =
  | { kind: "internal" }
  | { kind: "model" | "vendor"; key: string; hosting: "outside" | "self_hosted_us"; baa: boolean };

/** Lowest confidence at which an agent may act without a person (below it, the work goes to the specialist queue). */
export const MIN_CONFIDENCE = 0.7;
/** Clean approvals in a row (approved without edits, no complaint or error) before a level-up is suggested to the owner. */
export const CLEAN_APPROVALS_FOR_SUGGESTION = 20;
