import { describe, it, expect } from "vitest";
import { passRates, adverseImpact, auditCsv, FOUR_FIFTHS, MIN_GROUP } from "@/products/run/hiring/fairness";

/**
 * Fairness checks (Hiring pack H6): pass rates by group, adverse-impact alerts by the four-fifths rule (EEOC Uniform
 * Guidelines), and an export clients can hand to a bias auditor. Small groups are hidden so nobody can be singled out.
 */

const rows = (group: string, passed: number, failed: number) => [
  ...Array.from({ length: passed }, () => ({ group, passed: true })), ...Array.from({ length: failed }, () => ({ group, passed: false }))];

describe("pass rates", () => {
  it("counts candidates and passes per group", () => {
    const r = passRates([...rows("A", 8, 2), ...rows("B", 5, 5)]);
    expect(r).toEqual([
      { group: "A", n: 10, passed: 8, rate: 0.8, suppressed: false },
      { group: "B", n: 10, passed: 5, rate: 0.5, suppressed: false },
    ]);
  });
  it(`hides the numbers for groups smaller than ${MIN_GROUP}`, () => {
    const r = passRates([...rows("A", 8, 2), ...rows("C", 1, 2)]);
    expect(r.find((g) => g.group === "C")).toEqual({ group: "C", n: null, passed: null, rate: null, suppressed: true });
  });
  it("treats a missing or declined answer as its own group, never guessed", () => {
    const r = passRates([...rows("A", 5, 0), { group: "", passed: true }, { group: null as never, passed: false }]);
    expect(r.map((g) => g.group)).toContain("Not given");
  });
});

describe("adverse impact (four-fifths rule)", () => {
  it(`flags a group whose pass rate is under ${FOUR_FIFTHS * 100}% of the highest group's`, () => {
    const a = adverseImpact(passRates([...rows("A", 8, 2), ...rows("B", 5, 5)]));
    expect(a.reference).toBe("A");
    expect(a.alerts).toEqual([{ group: "B", ratio: 0.625, message: expect.stringMatching(/62\.5%/) }]);
  });
  it("doesn't flag groups within four fifths", () => {
    expect(adverseImpact(passRates([...rows("A", 8, 2), ...rows("B", 7, 3)])).alerts).toEqual([]);
  });
  it("never compares hidden small groups, and says when there is too little data", () => {
    const a = adverseImpact(passRates([...rows("A", 8, 2), ...rows("C", 0, 3)]));
    expect(a.alerts).toEqual([]);
    expect(a.enoughData).toBe(false);
  });
});

describe("audit export", () => {
  it("writes a CSV with one row per group and the ratio to the reference group", () => {
    const csv = auditCsv({ roleName: "Dental assistant", stage: "screen", from: "2026-11-01", to: "2026-11-30" }, passRates([...rows("A", 8, 2), ...rows("B", 5, 5)]));
    const lines = csv.trim().split("\r\n");
    expect(lines[0]).toBe("role,stage,from,to,group,candidates,passed,pass_rate,impact_ratio,flag");
    expect(lines[1]).toBe("Dental assistant,screen,2026-11-01,2026-11-30,A,10,8,0.8000,1.0000,");
    expect(lines[2]).toBe("Dental assistant,screen,2026-11-01,2026-11-30,B,10,5,0.5000,0.6250,below four-fifths");
  });
  it("can't be used to inject spreadsheet formulas", () => {
    const csv = auditCsv({ roleName: "=HYPERLINK(\"x\")", stage: "screen", from: "a", to: "b" }, passRates(rows("A", 5, 0)));
    expect(csv).not.toMatch(/\n=|,=/);
    expect(csv).toContain("'=HYPERLINK");
  });
});
