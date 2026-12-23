import { mockEngine } from "@/products/prove/research/adapters/mock";
import { protocolFor } from "@/products/prove/research/profiles";
import { segmentsFor, spread } from "@/products/prove/research/personas";
import { AudienceSchema, InputsSchema, ReactionInputsSchema, panelView, validateResult, type ModelType, type ResearchResult, type RunPlan, type ExperimentInputs } from "@/products/prove/research/types";

const audience = AudienceSchema.parse({
  description: "Owners and office managers of independent dental clinics in Texas", industries: ["Dental clinics"], companySizes: [],
  locations: ["Texas"], jobTitles: ["Practice owner", "Office manager"],
});

/** Inputs for the results-page tests: a two-option buyer panel, or a Reaction run with `rounds` rounds. */
export function sampleInputs(modelType: "buyer_panel" | "reaction", rounds = 2, personaCount = 20): ExperimentInputs {
  if (modelType === "reaction") return ReactionInputsSchema.parse({
    announcementType: "price_rise", rounds, personaCount,
    stakeholders: [{ kind: "customers", label: "Texas clinic owners", weight: "high" }, { kind: "employees", label: "Office managers" }],
    seedDocuments: [{ title: "Price letter", text: "From March our plan costs more." }],
  });
  return InputsSchema.parse({ options: ["$99 a month", "$899 a year"], segments: ["Texas clinic owners", "Office managers"], personaCount, rounds });
}

/** A finished mock run's result, through the same plan shape the research layer sends an engine. */
export async function mockResult(tenantId: string, modelType: "buyer_panel" | "reaction" = "buyer_panel", rounds = 2): Promise<ResearchResult> {
  const inp = sampleInputs(modelType, rounds);
  const pv = panelView(inp);
  const groups = spread(pv.personaCount, segmentsFor(audience, pv));
  const groupOf = (i: number) => { let n = i; for (const g of groups) { if (n < g.count) return g.name; n -= g.count; } return groups[0].name; };
  const plan: RunPlan = {
    tenantId, modelType: modelType as ModelType, brief: "We sell an AI receptionist for dental clinics in Texas.", audience, inputs: inp,
    focusGroup: { groups, personas: Array.from({ length: pv.personaCount }, (_, i) => ({
      key: `P${String(i + 1).padStart(2, "0")}`, segment: groupOf(i), label: `Persona ${i + 1}`, role: i % 2 ? "Office manager" : "Practice owner",
      demographics: { ageBand: "35–50", location: "Texas", companySize: "11–50", industry: "Dental clinics" }, income: "$70k–$110k a year",
      needs: ["Fewer missed calls"], habits: ["Asks peers"], objections: ["Price"], evidenceRefs: ["E1"],
    })) },
    evidence: [{ ref: "E1", title: "Dental practice market report", snippet: "", kind: "web", publishedAt: "2026-10-01" }],
    grounding: [], protocol: protocolFor(pv, pv.personaCount), limits: { maxTokens: 400_000 },
  };
  const clock = { t: 1_000_000 };
  const e = mockEngine({ durationMs: 1000, now: () => clock.t });
  const id = await e.createExperiment(plan);
  await e.run({ tenantId, experimentId: id });
  clock.t += 5000;
  const v = validateResult((await e.getResults({ tenantId, experimentId: id })).result);
  if (!v.ok) throw new Error(v.issues.join("; "));
  return v.result;
}
