/**
 * Fuller personas (finding IND-014, docs/industry/research/RULES.md): research practice gives each persona their part in
 * the buying decision, what sets them looking, how they judge options, what they use today and where they find out, and
 * marks which of those are assumed rather than taken from data. These tests pin the shape and the honesty mark.
 */
import { describe, it, expect } from "vitest";
import { demoWriter, type WriterInput } from "@/products/prove/research/personas";
import { PersonaFieldsSchema, PERSONA_PROFILE_FIELDS } from "@/products/prove/research/types";
import type { UseCase } from "@/products/prove/research/use-case";

const UC: UseCase = { offer: "Payroll software that pays staff on time for small businesses", replaces: ["spreadsheets"], users: [], buyers: ["CEO"], triggers: ["A missed payday"],
  switchRisk: "medium", priceLevel: "mid", jobs: ["Pay staff on time"], market: "b2b", country: "Nigeria", basis: "basic" };
const input = (over: Partial<WriterInput> = {}): WriterInput => ({
  tenantId: "00000000-0000-4000-8000-000000000001", brief: "Payroll software for small businesses", segment: "CEO", index: 0, facts: null, evidence: [], grounding: [],
  audience: { description: "Small business owners", industries: ["Retail"], locations: ["Lagos"], jobTitles: ["CEO"], companySizes: ["11-50"] },
  inputs: { options: ["₦50,000 a month"], segments: ["CEO"], questions: [], personaCount: 6, rounds: 2 } as never,
  useCase: UC, group: { kind: "decides", why: "Signs off spend." }, ...over,
}) as WriterInput;

describe("persona profile", () => {
  it("names the profile fields research teams use", () => {
    expect(PERSONA_PROFILE_FIELDS).toEqual(["buyingRole", "trigger", "criteria", "currentSolution", "channels"]);
  });

  it("an older persona without a profile still reads, with an empty one", () => {
    const p = PersonaFieldsSchema.parse({ segment: "CEO", label: "CEO, Lagos", role: "CEO", demographics: { ageBand: "45–60", location: "Lagos", companySize: "11–50", industry: "Retail" },
      income: "₦1m a month", needs: ["Pay on time"], habits: ["Asks peers"], objections: ["Price"] });
    expect(p.profile).toEqual({ buyingRole: "", trigger: "", criteria: [], currentSolution: "", channels: [], assumed: [] });
  });

  it("fills the profile from the use case and the group's part in the decision", async () => {
    const p = await demoWriter.write(input());
    expect(p.profile.buyingRole).toBe("decides");
    expect(p.profile.trigger).toBe("A missed payday");
    expect(p.profile.currentSolution).toBe("spreadsheets");
    expect(p.profile.criteria.length).toBeGreaterThan(0);
    expect(p.profile.channels.length).toBeGreaterThan(0);
  });

  it("marks what was assumed rather than taken from the business or from data", async () => {
    const known = await demoWriter.write(input());
    expect(known.profile.assumed).not.toContain("trigger");
    expect(known.profile.assumed).not.toContain("currentSolution");
    expect(known.profile.assumed).toContain("channels");
    const guessed = await demoWriter.write(input({ useCase: { ...UC, replaces: [], triggers: [] }, group: null }));
    expect(guessed.profile.assumed).toEqual(expect.arrayContaining(["buyingRole", "trigger", "currentSolution"]));
  });

  it("keeps a profile a person edits to the same limits", () => {
    const base = { segment: "CEO", label: "CEO", role: "CEO", demographics: { ageBand: "", location: "x", companySize: "x", industry: "x" }, income: "x", needs: [], habits: [], objections: [] };
    expect(PersonaFieldsSchema.safeParse({ ...base, profile: { buyingRole: "boss" } }).success).toBe(false);
    expect(PersonaFieldsSchema.safeParse({ ...base, profile: { criteria: Array(6).fill("x") } }).success).toBe(false);
    expect(PersonaFieldsSchema.safeParse({ ...base, profile: { trigger: "x".repeat(201) } }).success).toBe(false);
  });
});
