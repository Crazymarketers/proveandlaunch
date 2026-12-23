/**
 * When the next send of a repeating campaign is due. A monthly campaign first sent on the 31st used to skip February
 * and go out on 3 March, because JavaScript rolls a day that doesn't exist into the next month.
 */
import { describe, it, expect } from "vitest";
import { nextRepeat } from "@/products/messaging/messaging/repeat";

const from = (iso: string, every: "day" | "week" | "month", made: number) => nextRepeat(new Date(iso), every, made).toISOString();

describe("the next send of a repeating campaign", () => {
  it("adds days and weeks", () => {
    expect(from("2027-02-27T09:30:00Z", "day", 2)).toBe("2027-03-01T09:30:00.000Z");
    expect(from("2027-01-31T09:30:00Z", "week", 1)).toBe("2027-02-07T09:30:00.000Z");
  });
  it("uses the last day of a month that is too short, and goes back to the first send's day after it", () => {
    expect([1, 2, 3].map((n) => from("2027-01-31T09:30:00Z", "month", n).slice(0, 10))).toEqual(["2027-02-28", "2027-03-31", "2027-04-30"]);
    expect(from("2028-01-30T09:30:00Z", "month", 1).slice(0, 10)).toBe("2028-02-29");
  });
  it("crosses the year", () => {
    expect(from("2026-12-15T23:59:00Z", "month", 1)).toBe("2027-01-15T23:59:00.000Z");
  });
});
