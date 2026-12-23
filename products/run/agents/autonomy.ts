/**
 * The autonomy engine: how much an agent may do alone for one action, right now.
 *
 * Pure functions, no I/O, so every rule is pinned by tests (products/run/tests/agents/autonomy.test.ts):
 * - An action's class sets its ceiling. Money, legal, clinical and hiring never go above Recommend.
 * - Anything that sends to a person stays at Draft (a person approves it) until the owner turns unattended sending on.
 *   This keeps the decision of 2026-12-06 (auto-send off for every business): nothing re-enables sending silently.
 * - The business's limits (hours, money, discounts, channels) always win: outside them the agent only recommends.
 * - Autonomy is earned: after enough clean approvals the engine *suggests* one level up for the owner to accept. It never
 *   raises a level itself. A complaint or error steps the action down one level at once.
 */

import { CAPPED_CLASSES, CLEAN_APPROVALS_FOR_SUGGESTION, LEVEL_NAMES, type ActionClass, type Level, type Limits } from "./types";
import type { SkillAction } from "./skills";

/** What the agent may do with one task: watch, recommend, draft for approval, act, or act and coordinate follow-ups. */
export type Mode = "observe" | "recommend" | "draft" | "act" | "coordinate";
const MODES: Record<Level, Mode> = { 0: "observe", 1: "recommend", 2: "draft", 3: "act", 4: "coordinate" };
/** The mode for a level. */
export const modeFor = (level: Level): Mode => MODES[level];

/** The highest level an action class can ever reach. */
export function ceilingFor(c: ActionClass): Level {
  return CAPPED_CLASSES.includes(c) ? 1 : 4;
}

/** The level an action starts at when an agent is hired: reading and reporting at 3, everything else at Draft or its ceiling. */
export function startingLevel(a: Pick<SkillAction, "class">): Level {
  if (a.class === "read" || a.class === "report") return 3;
  return Math.min(2, ceilingFor(a.class)) as Level;
}

/** Reading and reporting stay inside the business's own systems, so working hours and channels don't apply to them. */
const touchesOutside = (a: Pick<SkillAction, "class">) => a.class !== "read" && a.class !== "report";

/** The engine's answer: the level that applies now, the mode, and every reason it was lowered (for the evidence log). */
export type Decision = { level: Level; mode: Mode; reasons: string[] };

/** What the engine needs to decide one task. */
export type DecideInput = {
  action: Pick<SkillAction, "class" | "sends" | "channel">;
  /** The level the owner set for this action (agents.autonomy). */
  level: Level;
  limits: Limits;
  /** The business's unattended sending switch (agents.settings), off by default. */
  unattendedSends: boolean;
  at: Date;
  amountCents?: number | null;
  discountPct?: number | null;
};

function localDayAndTime(at: Date, timeZone: string): { day: number; hhmm: string } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return { day, hhmm: `${get("hour")}:${get("minute")}` };
}

/** Every limit the task breaks, in plain words. Empty when it is inside all of them. */
export function limitBreaches(i: DecideInput): string[] {
  const out: string[] = [];
  if (touchesOutside(i.action)) {
    const h = i.limits.hours;
    if (!h) out.push("No working hours are set, so it doesn't act alone");
    else {
      const { day, hhmm } = localDayAndTime(i.at, h.timeZone);
      if (!h.days.includes(day)) out.push("It's a day the business is closed");
      else if (hhmm < h.start || hhmm >= h.end) out.push(`It's outside the hours set (${h.start}–${h.end})`);
    }
    if (i.action.channel && !i.limits.channels.includes(i.action.channel)) out.push(`The ${i.action.channel} channel isn't allowed without a person`);
  }
  if (i.discountPct != null && i.discountPct > 0 && i.discountPct > i.limits.maxDiscountPct) {
    out.push(i.limits.maxDiscountPct === 0 ? "The business never offers discounts without a person" : `The discount is above the ${i.limits.maxDiscountPct}% limit`);
  }
  if (i.amountCents != null && i.amountCents > i.limits.maxMoneyCents) out.push("The amount is above the money limit");
  return out;
}

/** Decides what the agent may do alone with one task. */
export function decide(i: DecideInput): Decision {
  const reasons: string[] = [];
  let level = i.level;
  const ceiling = ceilingFor(i.action.class);
  if (level > ceiling) {
    level = ceiling;
    reasons.push("Money, legal, clinical and hiring actions are never above Recommend");
  }
  if (i.action.sends && !i.unattendedSends && level > 2) {
    level = 2;
    reasons.push("A person approves every message until unattended sending is turned on");
  }
  if (level >= 3) {
    const breaches = limitBreaches(i);
    if (breaches.length) {
      level = 1;
      reasons.push(...breaches);
    }
  }
  return { level, mode: modeFor(level), reasons };
}

/** An action's autonomy counters, as stored in agents.autonomy. */
export type AutonomyState = { level: Level; cleanApprovals: number; suggestedLevel: Level | null };

/** Whether `level` is allowed for the action at all (its ceiling and the unattended-sending switch). */
export function allowedLevel(action: Pick<SkillAction, "class" | "sends">, level: Level, unattendedSends: boolean): { ok: true } | { ok: false; reason: string } {
  if (level > ceilingFor(action.class)) return { ok: false, reason: "Money, legal, clinical and hiring actions are never above Recommend" };
  if (action.sends && !unattendedSends && level > 2) return { ok: false, reason: "A person approves every message until unattended sending is turned on" };
  return { ok: true };
}

/**
 * Counts a person's approval. An edit starts the count again; enough clean approvals in a row suggest one level up
 * (only where that level is allowed). The level itself never changes here.
 */
export function afterApproval(s: AutonomyState, o: { action: Pick<SkillAction, "class" | "sends">; edited: boolean; unattendedSends: boolean }): AutonomyState {
  if (o.edited) return { ...s, cleanApprovals: 0, suggestedLevel: null };
  const clean = s.cleanApprovals + 1;
  let suggested = s.suggestedLevel;
  if (clean >= CLEAN_APPROVALS_FOR_SUGGESTION && suggested === null && s.level < 4) {
    const next = (s.level + 1) as Level;
    if (allowedLevel(o.action, next, o.unattendedSends).ok) suggested = next;
  }
  return { level: s.level, cleanApprovals: clean, suggestedLevel: suggested };
}

/** A complaint or an error: one level down at once (not below Recommend), the streak and any suggestion cleared. */
export function afterIncident(s: AutonomyState): AutonomyState {
  return { level: (s.level <= 1 ? s.level : s.level - 1) as Level, cleanApprovals: 0, suggestedLevel: null };
}

/** "Draft (a person approves before it happens)" style line for the "why" view. */
export function ruleText(level: Level, mode: Mode): string {
  const what: Record<Mode, string> = {
    observe: "it only watches and records",
    recommend: "it prepares the action and a person decides",
    draft: "it drafts and a person approves before anything happens",
    act: "it acts on its own inside the business's limits",
    coordinate: "it acts inside the limits and lines up the follow-up steps",
  };
  return `${LEVEL_NAMES[level]}: ${what[mode]}`;
}
