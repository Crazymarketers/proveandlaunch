import { AudienceSchema, panelView, type Audience, type ExperimentInputs, type MarketContext, type ModelType, type RunPlan } from "@/products/prove/research/types";
import { protocolFor } from "@/products/prove/research/profiles";
import { segmentsFor, spread } from "@/products/prove/research/personas";

/** A run plan as the research layer builds it, for adapter tests: approved persona records spread over the model's groups. */
export function testPlan(o: {
  tenantId: string; modelType: ModelType; inputs: ExperimentInputs; brief?: string; audience?: Audience; personas?: number; maxTokens?: number; market?: MarketContext;
}): RunPlan {
  const audience = o.audience ?? AudienceSchema.parse({ description: "Owners of small service businesses", jobTitles: ["Owner"], industries: ["Professional services"] });
  const n = o.personas ?? panelView(o.inputs).personaCount;
  const groups = spread(n, segmentsFor(audience, panelView(o.inputs)));
  const groupOf = (i: number) => { let k = i; for (const g of groups) { if (k < g.count) return g.name; k -= g.count; } return groups[0].name; };
  return {
    tenantId: o.tenantId, modelType: o.modelType, brief: o.brief ?? "We are raising the price of our monthly plan for every client from next quarter.", audience, inputs: o.inputs,
    focusGroup: {
      groups,
      personas: Array.from({ length: n }, (_, i) => ({
        key: `P${String(i + 1).padStart(2, "0")}`, segment: groupOf(i), label: `Persona ${i + 1}`, role: "Owner",
        demographics: { ageBand: "35–50", location: "Nairobi", companySize: "11–50", industry: "Professional services" }, income: "$70k–$110k a year",
        needs: ["Fewer surprises"], habits: ["Asks peers"], objections: ["Price"], evidenceRefs: ["E1"],
      })),
    },
    evidence: [{ ref: "E1", title: "World Bank, World Development Indicators: Kenya", snippet: "Internet users: 40 % of population (2023)", kind: "dataset", publishedAt: null }],
    grounding: [],
    protocol: protocolFor(panelView(o.inputs), n),
    limits: { maxTokens: o.maxTokens ?? 400_000 },
    ...(o.market ? { market: o.market } : {}),
  };
}
