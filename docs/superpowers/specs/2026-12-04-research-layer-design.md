# Shared research layer: design

Date: 2026-12-04. Thread "Build the shared research layer". Builds on PR 31 (`products/prove/research`). Approved to implement by
the person on 2026-12-04 ("start implementing").

## Why

Every research model (Buyer panel, Scenario simulation, Social reaction, Market simulation, and the new Ad test and Idea
test) must work the same way so a business can trust and compare results: real evidence first, evidence-backed
personas built partly from the business's own sales history, a human approves the focus group, one run protocol, every
claim traceable, predictions saved so real outcomes can score them later, and a fair, visible price. One business's
data never touches another's run.

## Goals

1. **Evidence** before each run: market data (web search), academic research (paper search), competitor news, and the
   business's own anonymised sales data. Each source stored per experiment with link, published date and retrieved
   date. Every claim in a result cites evidence ids or is labelled simulated opinion.
2. **Persona builder**: personas with role, demographics, income, needs, habits, objections and the evidence behind
   each, built from the audience definition, the evidence and the business's own data (lead stages, won/lost deals,
   lost reasons, call outcome tags) as anonymised counts. Stored per business in a reusable library.
3. **Focus group approval**: the proposed personas and group mix are shown before the run; an approver can edit,
   remove or add personas and change the mix, then approve. Nothing runs without approval. The approved group is frozen
   as a snapshot, which is what the engine receives.
4. **Run protocol**, the same for every engine: independent evaluation, group discussion (multiple rounds),
   adversarial review by a critic, individual interviews, synthesis. Engines return a transcript; the app checks it
   follows the protocol before accepting the result.
5. **Cross-model validation**: findings that overlap between models (segment fit, option scores, top objections, price
   acceptance) are compared across experiments of the same study and conflicts flagged.
6. **Calibration store**: every completed result saves a prediction with an id for later scoring.
7. **Cost control**: estimate tokens and credits before the run, show "up to N credits", hold credits at run, refund
   the unused part, full refund when we fail; persona count and rounds capped per plan.
8. **Tenant isolation**: row-level security on every new table; personas, evidence and grounding are only ever read
   inside the business's own context; no cross-tenant evidence cache.

## Non-goals

- Screens (the research screens thread builds them on these functions).
- Real engine HTTP adapters (engine threads) and a live LLM persona writer (the demo writer is deterministic, no spend).
- Scoring predictions against real results (Learning thread, "Prompt 9"); this layer only stores predictions.

## Anti-goals

- An engine or provider name, our dollar cost, or another business's data reaching a business.
- A run starting without approval, or charging more than the accepted estimate.
- Engine-supplied links shown as evidence (engines are untrusted; only evidence we gathered is shown).
- Names, emails or phone numbers from the CRM reaching personas, prompts or search queries.

## Approaches considered

- **A. App orchestrates every protocol stage with its own LLM calls; engines only simulate discussion.** Truly
  identical protocol, but throws away what each engine is good at and puts long LLM loops on Workers.
- **B. The protocol is a contract engines implement (chosen).** The app sends a `RunPlan` (approved personas, evidence,
  protocol settings, token cap); each engine runs the five stages and returns `{ result, transcript }`; the app checks
  the transcript conforms, traces claims, validates, stores. Same protocol everywhere, engines keep their strengths,
  and the checks live in one place. Agreed with the Ad test, Idea test and Reaction/Market threads.
- **C. Hybrid (engine does stages a, b, d; app does critic and synthesis).** Needs a pause/resume conversation with
  each engine mid-run; more moving parts for little gain.

## Design

### Flow and statuses

`draft → preparing → awaiting_approval → queued → individual_evaluation → group_discussion → adversarial_review →
interviews → synthesising → complete` (plus `failed`, `cancelled`). `building_personas` stays in the list for
compatibility but the layer now builds personas in `preparing`.

- `prepare(actor, meta, id)`: from draft (or a failed prepare). Charges the prepare fee (platform setting, **default 0:
  we absorb it**; switch on without code changes via the super admin `setResearchSettings`). Queues a `prepare` job.
- `prepare` job: gathers evidence, refreshes and drafts personas, proposes the focus group → `awaiting_approval`.
- `focusGroupFor`, `updatePersona`, `addPersona`, `removeFromFocusGroup`, `setGroupCounts` (approvers), then
  `approveFocusGroup`. Any change after approval returns it to proposed.
- `estimateCost(actor, id)` → `{ credits, estimateId }` (approved group needed). Business sees credits only.
- `run(actor, meta, id, { acceptedEstimateId })`: refuses without approval, with a stale estimate, over plan caps or
  without balance; holds the credits (ledger `usage`, op `research_tokens`).
- On complete: transcript checked, claims traced, result stored, prediction saved, cross-validation run, credits settled
  (actual capped at held, rest refunded). On failure or cancel: everything held is refunded.

### Permissions

`research.workspace` (owner, cmo) to view, prepare and run; new `research.approve` (owner, cmo) to edit and approve the
focus group. Members run research; only runs over the monthly budget need a lead's approval (Marketing department). The Marketing department thread maps these to marketing_lead/marketing_member (`marketing.approve`) and
adds the budget gate (`marketing.checkRunBudget`) in `run`.

### Evidence

`EvidenceSource { key, kind, gather(ctx) → EvidenceDraft[] }` registry. Built in: `market` (integrations
`research({kind:"web"})`), `academic` (`{kind:"papers"}`), `competitor` (news for competitor domains given on the
experiment), `business_data` (sales module's `audienceFacts`, anonymised counts, no link). Other threads register more
(Reaction/Market: World Bank `public_figures`). Search queries are built from the audience (industries, job titles,
locations) and a few brief keywords, capped at 120 characters; the full brief never leaves us. The Treg adapter gains
`treg.web.search` and `treg.web.search.publications`. A source that fails is skipped and noted; evidence ids are `E1`,
`E2`... per experiment. Stored in `research.evidence`.

### Personas

`research.personas` (library, per business): segment, label, role, demographics (age band, location, company size,
industry), income band, needs, habits, objections, evidence (title, link, date, kind), origin (built, edited, added),
grounding version. The demo `PersonaWriter` builds them deterministically from audience × segments, sales facts
(outcome tags → objections, won/lost by industry/size), evidence titles and Learning phrases. Existing active personas
that match the audience are reused before new ones are drafted.

### Focus groups

`research.focus_groups` (one per experiment: status proposed/approved, groups `[{name, count}]`, frozen snapshot on
approval) and `research.focus_group_members`. Size checked against the model's `ModelProfile.panel` and the plan cap.

### Engines

`ResearchEngine.createExperiment(plan: RunPlan)`; `getResults(ref)` → `{ result, transcript }`. `RunPlan` carries the
persona snapshot, evidence (id, title, kind, date; no URLs needed), Learning phrases, protocol (rounds, interview
count, questions) and `limits.maxTokens` (= the estimate). The mock engine implements all five stages.

Transcript check: stages appear in protocol order; every persona has an individual entry before any discussion entry;
discussion has the planned number of rounds; adversarial review has at least one critic challenge; interviews involve
at least one persona; every speaker is in the focus group or is the critic or moderator.

### Claim tracing

Themes, objections, recommendations, best/worst segments and confidence gain optional `evidenceIds`. After validation,
ids are filtered to evidence we gathered and each item gets `basis: "evidence" | "simulated_opinion"`. The stored
`evidence` list is ours (gathered items plus one "Simulated focus group" entry), never the engine's.

### Cross-model validation and calibration

Experiments may share a `studyId`. Findings come from segments, option scores, ranked objections and an optional
`findings` list (e.g. `price_acceptance`). Same dimension and subject across different models: a gap of 25 points or
more is a conflict (objections: top 3 in one, absent in the other). Stored in `research.validations`; event
`research.validation_conflict`. `research.predictions` saves `{ topObjections, bestSegments, optionScores, findings }`
with a `predictionId`; `predictionFor(q, id)` and `resultForTenant(q, id)` are exported; event
`research.prediction_recorded`.

### Learning feedback

Consumer `research.grounding` takes `learning.grounding_updated { modelType, segment, phrases }` inside the business's
row-level security into `research.grounding` (version bumped). The next prepare merges phrases into that segment's
personas as "What real customers said" evidence and publishes `research.personas_refreshed`.

### Cost

`ModelProfile { estimate(inputs, plan) → { llmCalls, tokens }, panel { min, max, step? }, maxRounds }` per model. Credits
= ceil(tokens / 1000 × price of `research_tokens`). Plan caps (`maxPersonas`, `maxRounds`) and the prepare fee live in
platform setting `research` with defaults (starter 20/2, growth 50/3, scale 100/4, enterprise 200/5). The estimate id
is a hash of the plan, the price and the caps, so any change makes it stale.

## Left to the builder

Exact copy, table column names, and default token constants (marked as estimates).
