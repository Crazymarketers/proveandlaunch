import { AdTestInputsSchema, AudienceSchema, PROTOCOL, type PersonaRecord, type RunPlan } from "@/products/prove/research/types";
import { estimateAdTest } from "@/products/prove/research/ad-test";

/** Ad test inputs: a text ad, a video script and an image ad (the image itself is supplied by each adapter's test setup). */
export const AD_TEST_INPUTS = AdTestInputsSchema.parse({
  goal: "sign_ups",
  ads: [
    { id: "a1", name: "Never miss a call", format: "text", headline: "Never miss a patient call again", body: "Our AI receptionist answers every missed call.", cta: "Start free" },
    { id: "a2", name: "Front desk video", format: "video_script", script: "Open on a ringing phone at a busy front desk. Cut to a calm receptionist." },
    { id: "a3", name: "Calendar image", format: "image", imageAssetId: "00000000-0000-4000-8000-0000000000a3", headline: "Booked while you sleep" },
  ],
  segments: ["Solo practices", "Groups of 3+ clinics"],
  personaCount: 12,
});

/** Persona records as the shared layer freezes them at approval (keys P01.., two segments, citing evidence E1). */
export const personaRecords = (n: number): PersonaRecord[] => Array.from({ length: n }, (_, i) => ({
  key: `P${String(i + 1).padStart(2, "0")}`, segment: i % 2 ? "Groups of 3+ clinics" : "Solo practices", label: `Clinic owner ${i + 1}`, role: "Practice owner",
  demographics: { ageBand: "35-44", location: "Texas", companySize: "1-10", industry: "Dental" }, income: "Clinic revenue $1–3M",
  needs: ["Fewer missed calls"], habits: ["Checks reviews before buying"], objections: ["Worried patients will hate a robot"], evidenceRefs: ["E1"],
}));

/** A run plan as the research module hands it to an engine after approval and an accepted estimate. */
export function adPlan(tenantId: string, over: Partial<RunPlan> = {}): RunPlan {
  const personas = personaRecords(AD_TEST_INPUTS.personaCount);
  return {
    tenantId, modelType: "ad_test",
    brief: "We sell an AI receptionist that answers missed calls for dental clinics.",
    audience: AudienceSchema.parse({ description: "Owners of independent dental clinics in Texas", industries: ["Dental"], jobTitles: ["Practice owner"] }),
    inputs: AD_TEST_INPUTS,
    focusGroup: { groups: [{ name: "Solo practices", count: personas.length / 2 }, { name: "Groups of 3+ clinics", count: personas.length / 2 }], personas },
    evidence: [{ ref: "E1", title: "Survey of clinic front desks", snippet: "Most missed calls happen over lunch.", kind: "web", publishedAt: "2026-10-01" }],
    grounding: [],
    protocol: { stages: PROTOCOL, rounds: AD_TEST_INPUTS.rounds, interviews: 2, questions: [] },
    limits: { maxTokens: estimateAdTest(AD_TEST_INPUTS, { personas: personas.length }).tokens },
    ...over,
  };
}
