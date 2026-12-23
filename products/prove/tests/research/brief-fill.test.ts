import { describe, it, expect } from "vitest";
import { fillFromBrief, showValue, editValue } from "@/app/marketing/research/new/brief-fill";
import { blankInputs } from "@/app/marketing/research/new/ModelInputs";
import type { FileRef } from "@/app/marketing/research/new/MediaFiles";

/** The smart brief filling the wizard: the prefill the research module returns, onto the wizard's own fields. */
const A = "00000000-0000-4000-8000-0000000000a1";
const files: FileRef[] = [{ key: "a", name: "demo.mp4", kind: "video", assetId: A, pct: 100, status: "ready" }];
const audience = { description: "Practice owners in dental clinics", industries: ["Dental clinics", "Physiotherapy"], companySizes: ["11-50"], locations: ["Texas"], jobTitles: ["Practice owner"] };

describe("fillFromBrief", () => {
  it("fills the brief and audience steps, lists joined the way the form takes them", () => {
    const r = fillFromBrief({ brief: "We sell an AI receptionist.", audience, inputs: {} }, "ad", blankInputs(), files, 40);
    expect(r.form).toEqual({ brief: "We sell an AI receptionist.", who: "Practice owners in dental clinics", industries: "Dental clinics, Physiotherapy", sizes: "11-50", locations: "Texas", titles: "Practice owner" });
  });
  it("Ad: goal, segments, questions and focus group size, capped by the plan", () => {
    const r = fillFromBrief({ brief: "b", audience, inputs: { goal: "sign_ups", segments: ["Solo clinics", "Groups"], questions: ["What would stop you?"], personaCount: 50 } }, "ad", blankInputs(), files, 30);
    expect([r.inputs.goal, r.inputs.segments, r.inputs.questions, r.inputs.personas]).toEqual(["sign_ups", "Solo clinics\nGroups", "What would stop you?", 30]);
  });
  it("Idea: problem, buyers, price, competitors and the brief's files", () => {
    const r = fillFromBrief({ brief: "b", audience, inputs: { problem: "Clinics miss calls.", market: "b2c", pricing: { currency: "EUR", proposedPrice: 99, model: "subscription_monthly" },
      alternatives: [{ name: "Ruby", kind: "competitor" }], personaCount: 24, media: [A, "00000000-0000-4000-8000-0000000000ff"] } }, "idea", blankInputs(), files, 50);
    expect([r.inputs.problem, r.inputs.sells, r.inputs.currency, r.inputs.price, r.inputs.pricing, r.inputs.alternatives, r.inputs.personas]).toEqual(["Clinics miss calls.", "b2c", "EUR", "99", "subscription_monthly", "Ruby", 24]);
    expect(r.inputs.media.map((f) => f.assetId)).toEqual([A]); // only files the person has here
  });
  it("Market: product, category, buyers and price; nothing the brief doesn't know is changed", () => {
    const before = { ...blankInputs(), markets: [{ name: "Kenya", kind: "country" as const, countryCode: "KE" }, { name: "Ghana", kind: "country" as const, countryCode: "GH" }] };
    const r = fillFromBrief({ brief: "b", audience, inputs: { product: { name: "FrontDesk", category: "Dental clinics", sells: "b2b", price: { amount: 49, currency: "USD", period: "monthly" } } } }, "market", before, files, 100);
    expect([r.inputs.product, r.inputs.category, r.inputs.sells, r.inputs.price, r.inputs.currency, r.inputs.period]).toEqual(["FrontDesk", "Dental clinics", "b2b", "49", "USD", "monthly"]);
    expect(r.inputs.markets).toEqual(before.markets);
  });
});

describe("brief values on screen", () => {
  it("shows and edits each kind of value in plain words", () => {
    expect(showValue("industries", ["Dental", "Physio"])).toBe("Dental, Physio");
    expect(showValue("price", { amount: 99, currency: "USD", period: "monthly" })).toBe("99 USD a month");
    expect(showValue("market", "b2b")).toBe("Businesses");
    expect(showValue("recommended_test", "idea_test")).toBe("Idea test");
    expect(showValue("focus_group_size", 24)).toBe("24");
    expect(editValue("industries", "Dental, Physio ,")).toEqual(["Dental", "Physio"]);
    expect(editValue("focus_group_size", "24")).toBe(24);
    expect(editValue("offer", "  AI receptionist ")).toBe("AI receptionist");
  });
});
