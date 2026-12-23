import { describe, it, expect } from "vitest";
import { ceilingFor, decide, afterApproval, afterIncident, type AutonomyState } from "@/products/run/agents/autonomy";
import { DEFAULT_LIMITS, Limits, CLEAN_APPROVALS_FOR_SUGGESTION } from "@/products/run/agents/types";
import { getAction, getSkill } from "@/products/run/agents/skills";

/**
 * Autonomy limits (tests first, Run Stage 2). The engine is pure: given the level an owner set, the action, the business's
 * limits and the moment, it says what the agent may do alone. These tests pin the rules the person cares about most:
 * auto-send stays off unless the owner turns it on, money/legal/clinical/hiring never pass Recommend, limits always win,
 * autonomy is earned by suggestion (never raised silently) and drops after a complaint or error.
 */

const sms = getAction(getSkill("scheduling")!, "offer_slot")!;   // message, sends, sms
const book = getAction(getSkill("scheduling")!, "book")!;        // booking, calendar
const refund = getAction(getSkill("follow_up")!, "propose_payment_plan")!; // money
const summary = getAction(getSkill("reporting")!, "daily_summary")!;     // report

// Tuesday 2026-12-08 15:00 UTC = 09:00 in Chicago.
const TUE_9AM_CHICAGO = new Date("2026-12-08T15:00:00Z");
const TUE_10PM_CHICAGO = new Date("2026-12-09T04:00:00Z");
const open: Limits = Limits.parse({
  hours: { start: "08:00", end: "20:00", timeZone: "America/Chicago", days: [1, 2, 3, 4, 5] },
  maxMoneyCents: 50_000, maxDiscountPct: 10, channels: ["sms", "calendar", "email", "phone", "system"],
});
const base = { limits: open, unattendedSends: true, at: TUE_9AM_CHICAGO };

describe("ceilings", () => {
  it("caps money, legal, clinical and hiring actions at Recommend", () => {
    for (const c of ["money", "legal", "clinical", "hiring"] as const) expect(ceilingFor(c)).toBe(1);
    expect(ceilingFor("booking")).toBe(4);
    expect(ceilingFor("message")).toBe(4);
  });

  it("never lets a money action act alone, even when the owner sets level 4 and the amount is inside limits", () => {
    const d = decide({ ...base, action: refund, level: 4, amountCents: 100 });
    expect(d.level).toBe(1);
    expect(d.mode).toBe("recommend");
    expect(d.reasons.join(" ")).toMatch(/never above Recommend/);
  });
});

describe("auto-send (decision 2026-12-06: a person approves every send)", () => {
  it("holds any action that sends to a person at Draft while unattended sending is off", () => {
    const d = decide({ ...base, unattendedSends: false, action: sms, level: 3 });
    expect(d.level).toBe(2);
    expect(d.mode).toBe("draft");
    expect(d.reasons.join(" ")).toMatch(/approves every message/);
  });

  it("lets a level-3 send act alone only when the owner has turned unattended sending on", () => {
    expect(decide({ ...base, action: sms, level: 3 }).mode).toBe("act");
  });

  it("doesn't hold back actions that send nothing (a booking) when unattended sending is off", () => {
    expect(decide({ ...base, unattendedSends: false, action: book, level: 3 }).mode).toBe("act");
  });
});

describe("limits", () => {
  it("starts every new agent with the strictest limits, so nothing acts alone", () => {
    const d = decide({ action: book, level: 3, limits: DEFAULT_LIMITS, unattendedSends: true, at: TUE_9AM_CHICAGO });
    expect(d.mode).not.toBe("act");
  });

  it("sends work outside the business's hours to a person", () => {
    const d = decide({ ...base, action: book, level: 3, at: TUE_10PM_CHICAGO });
    expect(d.mode).toBe("recommend");
    expect(d.reasons.join(" ")).toMatch(/outside the hours/);
  });

  it("sends work on a day the business is closed to a person", () => {
    const sunday = new Date("2026-12-13T16:00:00Z"); // Sunday 10:00 Chicago
    expect(decide({ ...base, action: book, level: 3, at: sunday }).mode).toBe("recommend");
  });

  it("refuses to act alone on a channel the owner hasn't allowed", () => {
    const d = decide({ ...base, limits: { ...open, channels: ["calendar"] }, action: sms, level: 3 });
    expect(d.mode).toBe("recommend");
    expect(d.reasons.join(" ")).toMatch(/sms/);
  });

  it("refuses a discount above the limit, and any discount when the limit is 0", () => {
    expect(decide({ ...base, action: sms, level: 3, discountPct: 15 }).mode).toBe("recommend");
    expect(decide({ ...base, limits: { ...open, maxDiscountPct: 0 }, action: sms, level: 3, discountPct: 5 }).mode).toBe("recommend");
    expect(decide({ ...base, action: sms, level: 3, discountPct: 10 }).mode).toBe("act");
  });

  it("refuses an amount above the money limit", () => {
    const d = decide({ ...base, action: book, level: 3, amountCents: 50_001 });
    expect(d.mode).toBe("recommend");
    expect(d.reasons.join(" ")).toMatch(/money limit/);
  });

  it("keeps level 0 as observe-only, whatever the limits", () => {
    expect(decide({ ...base, action: book, level: 0 }).mode).toBe("observe");
    expect(decide({ ...base, action: summary, level: 0 }).mode).toBe("observe");
  });

  it("maps levels to modes: 1 recommend, 2 draft, 3 act, 4 coordinate", () => {
    expect(decide({ ...base, action: book, level: 1 }).mode).toBe("recommend");
    expect(decide({ ...base, action: book, level: 2 }).mode).toBe("draft");
    expect(decide({ ...base, action: book, level: 3 }).mode).toBe("act");
    expect(decide({ ...base, action: book, level: 4 }).mode).toBe("coordinate");
  });
});

describe("earned autonomy", () => {
  const start: AutonomyState = { level: 2, cleanApprovals: 0, suggestedLevel: null };

  it("suggests one level up after enough clean approvals, but never raises the level itself", () => {
    let s = start;
    for (let i = 0; i < CLEAN_APPROVALS_FOR_SUGGESTION - 1; i++) s = afterApproval(s, { action: book, edited: false, unattendedSends: true });
    expect(s.suggestedLevel).toBeNull();
    s = afterApproval(s, { action: book, edited: false, unattendedSends: true });
    expect(s.level).toBe(2);
    expect(s.suggestedLevel).toBe(3);
  });

  it("starts the count again when a person edits before approving", () => {
    let s: AutonomyState = { ...start, cleanApprovals: CLEAN_APPROVALS_FOR_SUGGESTION - 1 };
    s = afterApproval(s, { action: book, edited: true, unattendedSends: true });
    expect(s.cleanApprovals).toBe(0);
    expect(s.suggestedLevel).toBeNull();
  });

  it("never suggests a capped action above Recommend", () => {
    let s: AutonomyState = { level: 1, cleanApprovals: 0, suggestedLevel: null };
    for (let i = 0; i < CLEAN_APPROVALS_FOR_SUGGESTION * 2; i++) s = afterApproval(s, { action: refund, edited: false, unattendedSends: true });
    expect(s.suggestedLevel).toBeNull();
  });

  it("never suggests letting a send act alone while unattended sending is off", () => {
    let s = start;
    for (let i = 0; i < CLEAN_APPROVALS_FOR_SUGGESTION; i++) s = afterApproval(s, { action: sms, edited: false, unattendedSends: false });
    expect(s.suggestedLevel).toBeNull();
  });

  it("steps down one level on a complaint or error, clears the streak and any suggestion, and never below Recommend", () => {
    const s = afterIncident({ level: 3, cleanApprovals: 12, suggestedLevel: 4 });
    expect(s).toEqual({ level: 2, cleanApprovals: 0, suggestedLevel: null });
    expect(afterIncident({ level: 1, cleanApprovals: 3, suggestedLevel: null }).level).toBe(1);
    expect(afterIncident({ level: 0, cleanApprovals: 0, suggestedLevel: null }).level).toBe(0);
  });
});
