/**
 * The research module and its shared research layer: a business runs a brief past one of the research models and gets
 * back one standard ResearchResult, whichever engine ran it.
 *
 * The flow, the same for every model:
 *   createExperiment (draft) → prepare (evidence gathered, personas drafted: awaiting_approval) → a person edits and
 *   approves the focus group → estimateCost → run with the accepted estimate (credits held) → the engine runs the
 *   protocol → the result is checked (protocol, citations), stored, saved as a prediction, compared with other models,
 *   and the unused credits returned.
 *
 * - The business always comes from the signed-in person, every call is checked on the server (research.workspace to view
 *   and prepare, and to run within budget; research.approve to change and approve a focus group), and runs inside that business's
 *   row-level security. Nothing from one business is ever read for another's run.
 * - Engines are only called by the background job, never while a request waits; their answers are checked before
 *   anything is stored, their error text is never shown, and which engine ran is only shown in the super admin console.
 * - Preparing, creating or running an experiment needs the person's acceptance of the current AI simulation disclaimer (products/prove/disclaimer).
 *
 * This file is the module's front door. The work lives in ./experiment/, one file per stage of an experiment, so a
 * fix to one stage can't disturb the others (review 2026-12-20, finding F-102).
 */
import "server-only";
import "./ad-test"; // registers the Ad test profile with the shared layer
import "./media/evidence-source"; // registers what was seen and heard in the business's files as evidence
import "./models/idea-test/profile"; // registers the Idea test profile with the shared layer
export * from "./types";
export { simulatedClaimsIn, SIMULATED_CLAIM_MESSAGE, type SimulatedClaim } from "./claims";
export { registerModelProfile, type ModelProfile, type PlanShape, type WorkEstimate } from "./profiles";
export { registerEvidenceSource, type EvidenceSource, type EvidenceDraft } from "./evidence";
export { type Result } from "./tx";
export { type UseCase, type UseCaseView } from "./use-case";
export { startMediaUpload, putMediaPart, completeMediaUpload, deleteMediaAsset, listMediaAssets, purgeMedia } from "./media/actions";
export { runMediaJobs, mediaEvidenceFor, type BusinessEvidence } from "./media/analysis";
export { experimentActivity, type Activity, type ActivityStep, type ActivityFile, type ActivityLine } from "./activity";
export { mediaSummaryFor, type MediaSummary } from "./media/evidence-source";
export { type MediaAsset, type MediaStatus } from "./media/store";
export { MEDIA_KINDS, MEDIA_LIMITS, ACCEPTED_LABELS, BUSINESS_MEDIA_QUOTA, type MediaKind, type MediaMime } from "./media/formats";
export { startBrief, updateBrief, addTextTurn, addSpokenTurn, suggestBrief, briefFor, listBriefs, setBriefField, briefPrefill, type BriefView } from "./brief/actions";
export { runBriefJobs } from "./brief/jobs";
export { autofillBrief } from "./brief/autofill";
export { readTypedBrief, READ_LABELS, type BriefRead } from "./brief/read-brief";
export { BRIEF_FIELDS, FIELD_LABELS, type BriefField } from "./brief/fields";
export { type ExperimentSummary, HOURLY_LIMIT, kindOn, MAX_ACTIVE, MAX_ATTEMPTS, MAX_RUN_MS, type Meta, TOKEN_OP, mediaAnalysisOn, setJobTenantsForTests, setJobTimingForTests } from "./experiment/common";
export { cancel, createExperiment, experimentForEditing, followUp, getResults, getStatus, listExperiments, prepare, purgeAdImages, purgeDiscussions, uploadAdImage } from "./experiment/lifecycle";
export { type CompareRow, type LibraryFilter, type LibraryRow, type OwnerOverview, type Progress, type StageState, type WorkspaceLimits, compare, library, ownerOverview, progress, workspaceLimits } from "./experiment/workspace";
export { type DiscussionView, type EvidenceView, type FocusGroupView, type LocalView, type PlanView, type VoiceView, addPersona, approveFocusGroup, editFocusGroupPersona, evidenceFor, focusGroupFor, listPersonas, moveToGroup, removeFromFocusGroup, reopenFocusGroup, updatePersona, viewDiscussion, viewLocal, viewPlan } from "./experiment/focus-group";
export { type CostEstimate, estimateCost } from "./experiment/cost";
export { run } from "./experiment/running";
export { creditBalance, queueVariantRun, variantRunCredits } from "./experiment/variants";
export { type TranscriptView, type ValidationView, buyerProfileFor, transcriptFor, validationsFor } from "./experiment/after-run";
export { type AdCreative, type Prediction, adCreatives, enginesForConsole, hasBuyerProfile, predictionFor, resultForTenant, runDetailsForConsole, sendBuyerProfile, sendBuyerProfileIn } from "./experiment/handoff";
export { applyGrounding } from "./experiment/feedback";
export { prepareNow, runResearchJobs } from "./experiment/jobs";
