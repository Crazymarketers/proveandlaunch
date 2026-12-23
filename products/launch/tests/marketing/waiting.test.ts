import { describe, it, expect } from "vitest";
import { waiting } from "@/products/launch/marketing/waiting";

/**
 * Approval turnaround (docs/industry/marketing/RULES.md, IND-018): slow approvals are the top complaint about marketing
 * workflow tools, so each waiting item says how long it has waited, is marked overdue after a day, and says the owner
 * should step in after three days.
 */
const now = new Date("2026-12-21T12:00:00Z");
const before = (hours: number) => new Date(now.getTime() - hours * 3600_000);

describe("how long an approval has waited", () => {
  it("is on time for the first day", () => {
    expect(waiting(before(3), now)).toEqual({ label: "Waiting 3 hours", overdue: false, escalate: false });
    expect(waiting(before(0.2), now).label).toBe("Waiting under an hour");
  });
  it("is overdue after a day, and asks for the owner after three", () => {
    expect(waiting(before(30), now)).toEqual({ label: "Waiting 1 day", overdue: true, escalate: false });
    expect(waiting(before(80), now)).toEqual({ label: "Waiting 3 days", overdue: true, escalate: true });
  });
});
