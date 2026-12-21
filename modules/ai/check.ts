/**
 * Checks a model answer before anyone sees it. Unknown fields are dropped by the schema, every point must cite a
 * real source, lengths are capped, and contact details or links that aren't in the lead's own data are removed.
 * Returns null when nothing usable is left, so the rep gets "try again" rather than a half-made answer.
 */
import { cleanText, keepCited, scrubDraft, type Allowed, type Point } from "@/shared/security/prompt-guard";
import { SCHEMAS, type Task } from "./schemas";

/**
 * A checked call brief: research points, talking points, questions and one next action, each point citing its
 * sources.
 */
export type Brief = { research: Point[]; talkingPoints: Point[]; questions: string[]; nextAction: Point };
/** A follow-up email draft: recipient (set on the server), subject, body and the sources it used. */
export type FollowUp = { to: string | null; lead: string; subject: string; body: string; sources: string[] };
/** A meeting or call summary: cited points, the outcome it suggests and the next step. */
export type Summary = { points: Point[]; outcome: "interested" | "too_expensive" | "not_now" | "wrong_fit" | null; nextStep: string };

function points(items: Point[], known: Set<string>, allowed: Allowed, max: number): Point[] {
  return keepCited(items.map((p) => ({ text: scrubDraft(cleanText(p.text, 400), allowed).text, sources: p.sources.slice(0, 6) })), known).slice(0, max);
}

/** Validates and cleans a model answer for the task. Returns null when nothing usable is left. */
export function checkAnswer(task: "brief", raw: unknown, known: Set<string>, allowed: Allowed): Brief | null;
/** Checks a follow-up draft. */
export function checkAnswer(task: "follow_up", raw: unknown, known: Set<string>, allowed: Allowed): Omit<FollowUp, "to" | "lead"> | null;
/** Checks a meeting or call summary. */
export function checkAnswer(task: "summary", raw: unknown, known: Set<string>, allowed: Allowed): Summary | null;
/**
 * Checks a model's answer before anything is saved: the schema, every point citing a source we gave it, length caps,
 * and no contact details or links that aren't in the lead's own data. Returns null when nothing usable is left, so a
 * bad answer is never shown.
 */
export function checkAnswer(task: Task, raw: unknown, known: Set<string>, allowed: Allowed): Brief | Omit<FollowUp, "to" | "lead"> | Summary | null {
  if (task === "brief") {
    const p = SCHEMAS.brief.safeParse(raw);
    if (!p.success) return null;
    const research = points(p.data.research, known, allowed, 5);
    const talkingPoints = points(p.data.talkingPoints, known, allowed, 5);
    const [nextAction] = points([p.data.nextAction], known, allowed, 1);
    if (!nextAction || (!research.length && !talkingPoints.length)) return null;
    const questions = p.data.questions.map((q) => scrubDraft(cleanText(q, 200), allowed).text).filter(Boolean).slice(0, 4);
    return { research, talkingPoints, questions, nextAction };
  }
  if (task === "follow_up") {
    const p = SCHEMAS.follow_up.safeParse(raw);
    if (!p.success) return null;
    const subject = scrubDraft(cleanText(p.data.subject.replace(/\s+/g, " "), 150), allowed).text;
    const body = scrubDraft(cleanText(p.data.body, 2000), allowed).text;
    if (!subject || !body) return null;
    return { subject, body, sources: [...new Set(p.data.sources.filter((id) => known.has(id)))] };
  }
  const p = SCHEMAS.summary.safeParse(raw);
  if (!p.success) return null;
  const pts = points(p.data.points, known, allowed, 6);
  if (!pts.length) return null;
  return { points: pts, outcome: p.data.outcome === "none" ? null : p.data.outcome, nextStep: scrubDraft(cleanText(p.data.nextStep, 200), allowed).text };
}
