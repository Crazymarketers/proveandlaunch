# hiring

The Hiring pack's core for Run (`docs/hiring-pack-design.md`, plan in `docs/hiring-pack-plan.md`). Role templates the
owner approves, the candidate record, applications scored by a deterministic rules engine, credential checks with proof,
a person's advance-or-reject decision, fairness reports and erasure. Owners only for now; Run must be switched on.

## Files

| File | What it holds |
| --- | --- |
| `spec.ts` | The role template schema: questions, weighted rubric, knockouts, required credentials, thresholds, languages, tone. Refuses protected characteristics. |
| `rules.ts` | `evaluate()` (pure, deterministic; never rejects, its strongest answer is `recommend_reject`) and `describeRules()` (every rule as a sentence the owner approves). |
| `seeds.ts` | Starter templates: dental assistant, registered nurse, HVAC technician, sales closer. |
| `fairness.ts` | Pass rates by group, four-fifths adverse-impact alerts, the auditor CSV. Groups under 5 are hidden. |
| `index.ts` | Commands: `createTemplate`, `saveDraft`, `approveVersion`, `listTemplates`, `addCandidate`, `openApplication`, `recordScreen`, `runCredentialChecks`, `recordManualCredential`, `decideApplication`, `shortlist`, `candidateRecord`, `recordSelfId`, `fairnessReport`, `exportFairnessAudit`, `eraseCandidate`. |

## Tables (`hiring` schema, migration 0071)

`templates`, `template_versions` (approved versions frozen by a trigger), `candidates`, `applications` (a rejection needs
the deciding person and a reason, enforced by a check and a trigger), `credential_checks`, `timeline` (append-only),
`self_id` (no grants at all: written by `hiring.record_self_id()`, counted by `hiring.fairness_rows()`, deleted by
`hiring.erase_self_id()`). Every table has RLS forced, an owners-only restrictive policy and the support gate.

## Events

Publishes `hiring.template_approved`, `hiring.application_evaluated`, `hiring.credential_checked`,
`hiring.review_decided`, `hiring.candidate_erased`. Ids only. Consumes none yet.

## Uses

`integrations` (`lookupRegistry`, `checkExclusions`: NPI registry, OIG and SAM.gov exclusion lists; demo data until each
source's flag is live). Never another module's tables.

## Not yet (needs Stages 2 to 5)

Voice screener and the separate scoring call (H3), sourcer, scheduler and ATS sync (H4), recruiter workspace screens
(H5), hiring results and the learning loop (H6), Baaraku pilot (H7). Tests: `products/run/tests/hiring/`, `platform/tests/integrations/credentials.test.ts`.
