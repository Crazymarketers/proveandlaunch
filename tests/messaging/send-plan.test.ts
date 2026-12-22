import { describe, it, expect } from "vitest";
import { sendPlan } from "@/app/sms/send/plan";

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
