import { z } from "zod";
import type { Queryable } from "@/shared/db/client";

/**
 * Platform-wide research settings the super admin changes without a code change (admin.platform_settings key
 * "research"): the prepare fee, and the focus group size and discussion rounds each plan allows.
 *
 * prepareFeeCredits: what gathering evidence and drafting personas costs a business, charged when they start preparing,
 * whether or not they approve the run. 0 (the default, decided 2026-12-04 pending the person's answer) means the
 * platform absorbs it.
 */
const Cap = z.object({ maxPersonas: z.number().int().min(1).max(10_000), maxRounds: z.number().int().min(1).max(20) }).strict();
/** Validates research settings before they are saved (fee and caps are bounded; plan keys are slugs). */
export const ResearchSettingsSchema = z.object({
  prepareFeeCredits: z.number().int().min(0).max(10_000),
  planCaps: z.record(z.string().regex(/^[a-z0-9_-]{1,40}$/), Cap),
  /** For a plan not listed in planCaps. */
  defaultCap: Cap,
}).strict();
/** Research settings after validation. */
export type ResearchSettings = z.output<typeof ResearchSettingsSchema>;

/** Used until the super admin saves their own settings. */
export const DEFAULT_RESEARCH_SETTINGS: ResearchSettings = {
  prepareFeeCredits: 0,
  planCaps: {
    starter: { maxPersonas: 20, maxRounds: 2 },
    growth: { maxPersonas: 50, maxRounds: 3 },
    scale: { maxPersonas: 100, maxRounds: 4 },
    enterprise: { maxPersonas: 200, maxRounds: 5 },
  },
  defaultCap: { maxPersonas: 20, maxRounds: 2 },
};

/** Platform context only (the settings table is platform-only). Missing or damaged settings fall back to the defaults. */
export async function researchSettings(q: Queryable): Promise<ResearchSettings> {
  const v = (await q.query<{ value: unknown }>("select value from admin.platform_settings where key = 'research'")).rows[0]?.value;
  if (!v) return DEFAULT_RESEARCH_SETTINGS;
  const p = ResearchSettingsSchema.safeParse({ ...DEFAULT_RESEARCH_SETTINGS, ...(v as object) });
  return p.success ? p.data : DEFAULT_RESEARCH_SETTINGS;
}

/** The focus group cap for a plan, or the default cap when the plan has none. */
export const capFor = (s: ResearchSettings, planKey: string | null) => (planKey && s.planCaps[planKey]) || s.defaultCap;
