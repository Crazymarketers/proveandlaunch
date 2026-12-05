import { z } from "zod";

/** What the model must answer with, per task. Kept simple so it works as a structured-output schema; limits are enforced after. */
const Point = z.object({ text: z.string(), sources: z.array(z.string()) });
/** Outcomes a summary may suggest. */
export const OUTCOME_CHOICES = ["interested", "too_expensive", "not_now", "wrong_fit", "none"] as const;

/** The answer schema for each task. */
export const SCHEMAS = {
  brief: z.object({ research: z.array(Point), talkingPoints: z.array(Point), questions: z.array(z.string()), nextAction: Point }),
  follow_up: z.object({ subject: z.string(), body: z.string(), sources: z.array(z.string()) }),
  summary: z.object({ points: z.array(Point), outcome: z.enum(OUTCOME_CHOICES), nextStep: z.string() }),
} as const;

/** An assistant task: call prep (brief), follow-up or summary. */
export type Task = keyof typeof SCHEMAS;
/** A model answer that passed the schema but not yet the checks. */
export type RawAnswer<T extends Task> = z.infer<(typeof SCHEMAS)[T]>;
