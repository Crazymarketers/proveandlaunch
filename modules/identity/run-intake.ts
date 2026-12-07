/**
 * Run's first two questions: which industry the business is in, and which result it wants agents to deliver.
 *
 * Asked at sign-up when "Agents" is chosen, and by the super admin in Create a business when Run is on. Stored on the
 * business (identity.tenants.run_intake, migration 0068) so the agents module (Stage 2) and the marketplace (Stage 4)
 * can start from it. This list is the starting catalogue from docs/agents-product-design.md (packs in the blueprint's
 * order, plus General business). Stage 4 replaces it with the packs the super admin publishes; the stored values keep
 * working because they are the same plain labels.
 */

/** The industry and result a business chose for Run. */
export type RunIntake = { industry: string; result: string };

/** Industries in the blueprint's order, each with the 2–4 results its pack sells, in the client's own words. */
export const RUN_INDUSTRIES: readonly { industry: string; results: readonly string[] }[] = [
  { industry: "Dental", results: ["Fill empty chairs (fewer no-shows and late cancellations)", "Bring back overdue patients for recall", "Answer every call and book new patients"] },
  { industry: "Home services", results: ["Answer every call and book jobs", "Follow up every quote", "Get paid faster on finished jobs"] },
  { industry: "Property management", results: ["Fill vacant units faster", "Answer residents and log maintenance", "Collect rent on time"] },
  { industry: "E-commerce", results: ["Recover abandoned carts", "Answer customer questions around the clock", "Win back past customers"] },
  { industry: "Legal", results: ["Answer and qualify every new enquiry", "Book consultations", "Chase unpaid invoices"] },
  { industry: "Medical", results: ["Fill empty appointments", "Answer every call and book new patients", "Bring back overdue patients"] },
  { industry: "General business", results: ["Answer every call and message", "Follow up every lead", "Keep my calendar and inbox in order"] },
];

/** The results for an industry, or none when the industry isn't in the catalogue. */
export function resultsFor(industry: string): readonly string[] {
  return RUN_INDUSTRIES.find((x) => x.industry === industry)?.results ?? [];
}

/** Field errors for a chosen industry and result; empty when both are in the catalogue and belong together. */
export function checkRunIntake(i: { industry?: unknown; result?: unknown } | null | undefined): { industry?: string; result?: string } {
  const industry = typeof i?.industry === "string" ? i.industry : "";
  const result = typeof i?.result === "string" ? i.result : "";
  if (!RUN_INDUSTRIES.some((x) => x.industry === industry)) return { industry: "Choose your industry. Pick General business if none fits." };
  if (!resultsFor(industry).includes(result)) return { result: "Choose the result you want your agents to deliver." };
  return {};
}
