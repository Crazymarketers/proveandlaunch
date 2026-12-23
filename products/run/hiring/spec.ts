/**
 * The shape of a role template (Hiring pack H2): the questions the screener asks, the rubric that scores them, the
 * knockout rules, the credentials a role needs, languages, tone and the score thresholds. A template is plain data the
 * business reads and approves; products/run/hiring/rules.ts is the only code that applies it.
 *
 * Nothing here may ask about, or knock out on, a protected characteristic (blueprint section 18: recruiting AI
 * organises evidence only, protected characteristics excluded, humans decide). The schema refuses such fields and labels.
 */
import { z } from "zod";

/** Words that name a protected characteristic. A field or label containing one is refused. */
export const PROTECTED = /\b(age|dob|birth\w*|born|race|racial|ethnic\w*|religio\w*|sex|sexual\w*|gender|pregnan\w*|marital|married|disabilit\w*|national[ _]?origin|nationality|citizenship|veteran|genetic)\b/i;
const notProtected = (s: string) => !PROTECTED.test(s.replace(/_/g, " "));
const slug = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "Use lowercase letters, numbers and underscores");
const text = (max: number) => z.string().trim().min(1).max(max);

/** One screening question, its follow-ups for vague answers, its weight and what a 1, 3 and 5 answer looks like. */
export const Question = z.object({
  id: slug,
  text: text(300),
  followUps: z.array(text(300)).max(5),
  /** Share of the 0–100 score. All weights in a template add up to 100. */
  weight: z.number().int().min(1).max(100),
  rubric: z.object({ "1": text(300), "3": text(300), "5": text(300) }).strict(),
}).strict();

/** How a knockout compares the candidate's answer: yes required, equal to, one of, at least, at most. */
export const KNOCKOUT_OPS = ["is_true", "equals", "in", "gte", "lte"] as const;
/** A rule that must hold, checked against one structured answer. Never about a protected characteristic. */
export const Knockout = z.object({
  id: slug,
  label: text(160).refine(notProtected, "A knockout can't be about a protected characteristic"),
  field: slug.refine(notProtected, "A knockout can't be about a protected characteristic"),
  op: z.enum(KNOCKOUT_OPS),
  value: z.union([z.string().max(100), z.number(), z.boolean(), z.array(z.string().max(100)).max(60)]).optional(),
}).strict().refine((k) => k.op === "is_true" || k.value !== undefined, "This rule needs a value to compare with")
  .refine((k) => k.op !== "in" || Array.isArray(k.value), "“One of” needs a list")
  .refine((k) => !["gte", "lte"].includes(k.op) || typeof k.value === "number", "“At least” and “at most” need a number");

/** Credentials the checker can verify. `exclusion` means the federal exclusion lists. */
export const CREDENTIAL_KINDS = ["nursing_license", "clinician_npi", "dental_license", "contractor_license", "certification", "exclusion"] as const;
/** A credential the role needs, optionally in one state. */
export const RequiredCredential = z.object({
  kind: z.enum(CREDENTIAL_KINDS),
  label: text(160),
  state: z.string().regex(/^[A-Z]{2}$/).optional(),
}).strict();

/** A whole role template version. */
export const TemplateSpec = z.object({
  roleName: text(80),
  summary: text(400),
  questions: z.array(Question).min(1).max(20),
  knockouts: z.array(Knockout).max(20),
  requiredCredentials: z.array(RequiredCredential).max(10),
  /** At or above `advance` goes to a person to advance; within `borderlineBand` below it goes to a person to decide. */
  thresholds: z.object({ advance: z.number().min(0).max(100), borderlineBand: z.number().min(0).max(30) }).strict(),
  languages: z.array(z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/)).min(1).max(10),
  voice: z.object({ tone: text(200) }).strict(),
}).strict()
  .refine((s) => s.questions.reduce((n, q) => n + q.weight, 0) === 100, { message: "Question weights must add up to 100", path: ["questions"] })
  .refine((s) => new Set(s.questions.map((q) => q.id)).size === s.questions.length, { message: "Each question needs its own id", path: ["questions"] })
  .refine((s) => new Set(s.knockouts.map((k) => k.id)).size === s.knockouts.length, { message: "Each rule needs its own id", path: ["knockouts"] });

/** A parsed, valid template. */
export type Spec = z.infer<typeof TemplateSpec>;
/** A knockout rule. */
export type KnockoutRule = z.infer<typeof Knockout>;
/** A credential kind. */
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];

/**
 * What a credential check found. verified/clear pass; expired, excluded fail; not_found and possible_match go to a
 * person; demo (no live source switched on) and error never count as checked.
 */
export const CREDENTIAL_STATUSES = ["verified", "clear", "expired", "not_found", "excluded", "possible_match", "demo", "error"] as const;
/** One credential check result. */
export type CredentialStatus = (typeof CREDENTIAL_STATUSES)[number];
