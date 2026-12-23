import { describe, it, expect } from "vitest";
import { combineLines, estimateLines, scheduleProblem, sendPlan, typedNumbers } from "@/app/sms/send/plan";

/** The Send button never promises a text to a number that can't get one (finding F-036). */
describe("the Send SMS button after the cost check", () => {
  const mtn = { numbers: 3, costUcr: 840_000 }, airtel = { numbers: 1, costUcr: null };
  it("counts only numbers with a price and says the rest won’t be sent", () => {
    expect(sendPlan([mtn, airtel], null)).toEqual({ going: 3, canSend: true, note: "1 number is on a network we don’t price yet. It won’t be sent." });
  });
  it("can’t start when no number has a price", () => {
    expect(sendPlan([{ numbers: 2, costUcr: null }], null)).toEqual({ going: 0, canSend: false, note: "2 numbers are on networks we don’t price yet. They won’t be sent." });
    expect(sendPlan([], null).canSend).toBe(false);
  });
  it("from an allowance, asks to remove unpriced numbers first, as the server does", () => {
    expect(sendPlan([mtn, airtel], 5_000_000)).toEqual({ going: 3, canSend: false, note: "1 number is on a network we don’t price yet. Remove it, or ask the owner to send this." });
    expect(sendPlan([mtn], 5_000_000)).toEqual({ going: 3, canSend: true, note: null });
  });
});

describe("several messages to the same people (owner, 22 Dec 2026: add more messages and schedule them)", () => {
  const line = (network: string, numbers: number, costUcr: number | null) => ({ country: "NG", network, numbers, priceUcr: costUcr, costUcr });
  it("counts the people once and adds up what every message costs, per network", () => {
    const one = [line("mtn", 3, 300), line("glo", 1, 100)], two = [line("mtn", 3, 600), line("glo", 1, 200)];
    expect(combineLines([one, two])).toEqual([
      { country: "NG", network: "mtn", numbers: 3, priceUcr: null, costUcr: 900 },
      { country: "NG", network: "glo", numbers: 1, priceUcr: null, costUcr: 300 }]);
  });
  it("keeps a network without a price as unpriced, so the Send button doesn't count it", () => {
    const c = combineLines([[line("mtn", 2, 200), line("other", 1, null)], [line("mtn", 2, 200), line("other", 1, null)]]);
    expect(sendPlan(c, null).going).toBe(2);
  });
  it("asks for a time on a scheduled message, in the future and within 30 days", () => {
    const now = new Date("2026-12-22T10:00:00Z");
    expect(scheduleProblem({ when: "now", at: "" }, now)).toBeNull();
    expect(scheduleProblem({ when: "later", at: "" }, now)).toMatch(/Choose when/);
    expect(scheduleProblem({ when: "later", at: "2026-12-22T09:00:00Z" }, now)).toMatch(/already passed/);
    expect(scheduleProblem({ when: "later", at: "2027-02-01T09:00:00Z" }, now)).toMatch(/30 days/);
    expect(scheduleProblem({ when: "later", at: "2026-12-23T09:00:00Z" }, now)).toBeNull();
  });
  it("reads numbers separated by commas, new lines or spaces, once each", () => {
    expect(typedNumbers("08031234567, 08031234568,08031234567\n+2348031234569")).toEqual(["08031234567", "08031234568", "+2348031234569"]);
  });
});

describe("the live estimate per network (owner, 22 Dec 2026)", () => {
  const prices = { mtn: 1_000_000, airtel: 900_000, glo: 800_000, "9mobile": 800_000, other: null };
  it("multiplies each network's numbers by its price and every message's parts", () => {
    const e = estimateLines({ mtn: 3, glo: 1 }, [1, 2], prices);
    expect(e.lines).toEqual([{ network: "mtn", numbers: 3, costUcr: 9_000_000 }, { network: "glo", numbers: 1, costUcr: 2_400_000 }]);
    expect(e.totalUcr).toBe(11_400_000);
  });
  it("leaves numbers abroad and networks without a price unpriced, outside the total", () => {
    const e = estimateLines({ mtn: 1, other: 2, abroad: 4 }, [1], prices);
    expect(e.lines.map((l) => [l.network, l.costUcr])).toEqual([["mtn", 1_000_000], ["other", null], ["abroad", null]]);
    expect(e.totalUcr).toBe(1_000_000);
  });
});
