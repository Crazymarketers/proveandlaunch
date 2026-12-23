# Research module contract

The app side of research: a business runs a brief past one of four research models and gets back one standard
`ResearchResult`, whichever engine ran it. Code: `products/prove/research`. Tables: `research.experiments`, `research.jobs`
(migration 0033). Tests: `products/prove/tests/research`.

## Research models

| `modelType` | Shown to a business as | Engine (server and super admin only) |
| --- | --- | --- |
| `buyer_panel` | Buyer panel | TinyTroupe, once its service is live |
| `idea_test` | Idea test | Concordia (replaced Scenario simulation, 2026-12-04) |
| `reaction` | Reaction | MiroFish engine (`mirofish` adapter) |
| `market` | Market | AgentSociety 2 (`agentsociety` adapter) |
| `ad_test` | Ad test | TinyTroupe (`products/prove/research/adapters/tinytroupe.ts`) when `RESEARCH_TINYTROUPE_URL` and `ENGINE_SERVICE_TOKEN` are set, else the mock |

`routeFor()` in `products/prove/research/engine.ts` picks the engine for a new run. The Idea test goes to Concordia once
`RESEARCH_CONCORDIA_URL` and `ENGINE_SERVICE_TOKEN` are set. Reaction and Market go to their engine service once
`RESEARCH_MIROFISH_URL` / `RESEARCH_AGENTSOCIETY_URL` and `ENGINE_SERVICE_TOKEN` (32+ characters) are set; Reaction also
needs `RESEARCH_REACTION_LIVE=true`, which stays off until the MiroFish engine's memory graph (self-hosted Graphiti and
Neo4j, decided 2026-12-05) is in place. Everything else uses the mock engine. A run keeps the engine it started on; an
engine that answers `503 not_configured` fails the run straight away, never falling back to demo data. Engine names
never reach a business:
`getResults` returns `businessView()`, which drops `engine`, `engineCommit`, `llmModel` and `cost` from the run metadata.

## What screens call (`products/prove/research/index.ts`)

Every call takes the signed-in `Actor` (the business comes from the actor, never from the caller), checks
`research.workspace` (owners and CMOs) on the server, and runs inside that business's row-level security.

- `createExperiment(actor, meta, { modelType, brief, audience, inputs })` → `{ experimentId }`, saved as `draft`.
- `run(actor, meta, experimentId)` → queues a background job and returns at once. Up to `MAX_ACTIVE` (3) runs per business.
- `getStatus(actor, experimentId)` → `{ status, label, percent, error }`. Statuses: `draft`, `queued`, `building_personas`,
  `individual_evaluation`, `group_discussion`, `adversarial_review`, `interviews`, `synthesising`, `complete`, `failed`,
  `cancelled`. Never moves backwards.
- `getResults(actor, experimentId)` → the standard result (business view), once `complete`.
- `cancel(actor, meta, experimentId)` → `cancelled`; the engine is told to stop in the background.
- `listExperiments(actor)`, `buyerProfileFor(q, experimentId)` (for the sales hand-off), `runDetailsForConsole(superAdmin, id)`.

Events: `research.experiment_created`, `_queued`, `_completed`, `_failed`, `_cancelled`. No brief, audience or result
text in any payload or audit entry.

## What an engine adapter implements (`products/prove/research/contract.ts`)

`ResearchEngine`: `createExperiment(plan: RunPlan)`, `run(ref)`, `getStatus(ref)`, `getResults(ref)` →
`{ result, transcript }`, `cancel(ref)`, where `ref = { tenantId, experimentId }`. An engine answers `EngineNotFound` when the
business doesn't match. Only `runResearchJobs()` (the scheduled job, `/api/jobs/run`) calls an engine.

`plan.inputs` is the model's own inputs (`ReactionInputsSchema`, `MarketInputsSchema`, or the generic `InputsSchema`);
`runShape(modelType, inputs)` gives the panel size, rounds and questions for any model. Market plans also carry
`plan.market`: each market's World Bank figures, its affordability and the evidence ref to cite for them.

To add an engine: write the adapter in `products/prove/research/adapters/`, add it to `ENGINE_FACTORIES`, and route its model in
`routeFor()`. `products/prove/tests/research/engine-contract.test.ts` then runs it through a full experiment for every model it supports and
checks it returns a valid `ResearchResult`. HTTP adapters use `adapters/http.ts`, which follows the engine services' contract:
`POST /runs` with `start: false` (createExperiment; `inputs` carries brief, audience, inputs, focus_group, evidence,
grounding, protocol and, for Market, market; `limits.max_tokens` is the accepted estimate), `POST /runs/{id}/start` (run),
`GET /runs/{id}` with `X-Tenant-Id` (getStatus, getResults; `phase` maps onto our stages), `POST /runs/{id}/cancel`. A
scenario returns `{ research: <ResearchResult without runMetadata>, transcript, meta: { model_type, engine_commit, llm_model,
persona_count, rounds, duration_ms } }`; the adapter builds `runMetadata` from that and the service's token usage.

## The Idea test (`products/prove/research/models/idea-test`)

Design: `docs/superpowers/specs/2026-12-04-idea-test-design.md`. Its own inputs (`IdeaTestInputsSchema`: problem, B2B or
B2C, proposed price and pricing model, 3 to 6 price points or 0.6×/1×/1.4×/2× derived, alternatives with "doing nothing"
always added, features, segments, 10 to 60 personas in threes for B2B, 3/6/12-month horizon) and its own results section
(`ResearchResult.ideaTest`: viability, pricing, best customers, barriers, switching, features, retention, sceptic
challenge, B2B buying group, product changes, validation scenarios, predictions for the learning loop). Migration
`0039_research_idea_test.sql` swaps `scenario_simulation` for `idea_test` in the model type check.

It plugs into the shared research layer like any model: `panelView()` shows the layer its tested prices as options
("$99 a month") plus its segments, questions and 1 to 3 discussion rounds; `models/idea-test/profile.ts` registers
`IDEA_TEST_PROFILE` (estimate from the plan shape, 10 to 60 personas, a panel step of 3 for B2B only, so the layer's
`panel.step` may be a function of the inputs). Adapter: `adapters/concordia.ts` sends the approved focus group by key,
the evidence without links, the protocol and the accepted token cap, and returns the scenario's protocol transcript
(links and phone numbers the business didn't write are scrubbed from it) with `price_acceptance` findings per tested
price and `purchase_intent` at the proposed price. Scenario: `engines/concordia/service/scenarios/idea_test.py`.

Optional: `ask(ref, personaIds | "all", question)` answers follow-up questions for persona chat after a run. It is only
called from the job queue (operation `ask`), never while a request waits. Engines without it hide persona chat.

## The standard ResearchResult (`products/prove/research/types.ts`)

Checked with `ResearchResultSchema` before anything is stored; an invalid answer fails the run.

- `verdict` (one sentence), `confidence` { level: low | medium | high, reasons }
- `scores` per option (or per segment when there are no options)
- `personaReactions`: summary, first reaction, final stance and position, quote, objections
- `themes` and `objections`, ranked 1, 2, 3... by severity then frequency
- `segments`: best and worst, with why
- `recommendations`, ranked by expected impact
- `suggestedTests`: method, hypothesis, success metric, effort
- `buyerProfile`: industries, company size, locations, job titles, signals (for prospect search). Null for Reaction, and
  for Market when the product is B2C or no job titles were given: nothing is invented to fill it.
- `evidence`: sources with http(s) links only
- `runMetadata`: model, engine, engine commit, LLM model, persona count, rounds, tokens, cost, duration
- `reaction` (Reaction only): risk level and reasons, sentiment per stakeholder group, a timeline (round 0 = first
  reactions, then one point per round), ranked narratives, influencers (a role, never a name), backlash, competitor
  responses, ranked messaging.
- `market` (Market only): every market ranked with a score, a verdict (enter now / later / avoid), reasons and seven
  dimension scores each tagged `figure`, `simulation` or `ai_judgement`, an adoption curve, entry strategy, priority
  segments, localisation needs, economic risks, and its World Bank figures.

After the schema check, `checks.ts` `checkAgainstInputs` fails a result that answers a different question (other markets,
stakeholder groups, horizon or announcement type, or buyers where there are none).

## Reaction and Market in the shared layer (`products/prove/research/reaction-market.ts`)

- Focus groups: Reaction has one group per stakeholder group; Market one per market (`segmentsFor`). Panel limits:
  Reaction 20–200 personas, up to 10 rounds; Market 20–1,000 personas, one round per year of the horizon (1–3). The
  business's plan caps both lower.
- Estimates: `estimateReaction` adds reading the seed documents once and a summary per persona; `estimateMarket` adds a
  synthesis per market.
- Evidence source `public_figures` (Market only): nine World Development Indicators per country (income, growth,
  inflation, population, urban share, internet use, mobile subscriptions, account ownership, exchange rate), fetched from
  `api.worldbank.org` in the background and cached for 30 days in `research.public_figures` (public data, no tenant id;
  read by anyone, written only by the platform). One evidence item per country ("World Bank, World Development
  Indicators: <country>", CC BY 4.0). It runs before the built-in sources so the evidence cap can't crowd it out.
- After `traceClaims`, `traceMarket` replaces any figures with ours from the cache, keeps a `figure` basis only when the
  reason cites that market's own World Bank item (otherwise it becomes `ai_judgement`), and adds `segment_fit` (priority
  segments) and `price_acceptance` findings for cross-model validation. States and cities use their country's figures,
  flagged `countryLevel`. The price shown is always the one the business entered.

## The shared research layer (migration 0037)

Design: `docs/superpowers/specs/2026-12-04-research-layer-design.md`. Every model goes through the same steps:

1. `prepare(actor, meta, id)` → `preparing`: a background job gathers evidence (`products/prove/research/evidence.ts`: market web
   search, academic papers, competitor news, the business's own sales history as anonymised counts from
   `sales.audienceFacts`), stores it in `research.evidence` (E1, E2... with link, published and retrieved dates), drafts
   or reuses personas (`research.personas`, the business's library) and proposes a focus group → `awaiting_approval`.
   The prepare fee is the platform setting `research.prepareFeeCredits` (default 0; super admin `setResearchSettings`).
2. `focusGroupFor`, `updatePersona`, `addPersona`, `removeFromFocusGroup`, `moveToGroup`, then `approveFocusGroup`
   (permission `research.approve`). Approval freezes a snapshot; that is what the engine gets. Size is checked against
   the model's `ModelProfile.panel` and the plan cap.
3. `estimateCost` → `{ credits, estimateId }`; `run(actor, meta, id, { acceptedEstimateId })` holds the credits
   (ledger op `research_tokens`). Unused credits come back at the end; all of them on failure or cancel.
4. Engines receive a `RunPlan` (persona records with keys P01..., evidence without links, Learning phrases, protocol,
   `limits.maxTokens`) and return `{ result, transcript }`. `protocol.ts` checks the five stages (independent evaluation,
   group discussion, adversarial review, interviews, synthesis) and traces every claim to gathered evidence or labels it
   `simulated_opinion`; the evidence list shown is always ours.
5. On completion: transcript saved, prediction saved (`research.predictions`, `predictionFor`), findings compared with
   other models in the same `studyId` (`research.validations`, `validationsFor`), event `research.validation_conflict`.

Plug-in points for model threads: `registerModelProfile(modelType, { estimate, panel, maxRounds })`,
`registerEvidenceSource({ key, gather })`. Learning feeds back through `learning.grounding_updated` (consumer
`research.grounding`). Tests: `products/prove/tests/research/layer.test.ts`.

## Ad test (`ad_test`, migration 0041)

Design: `docs/superpowers/specs/2026-12-04-ad-test-design.md`. Plan: `docs/superpowers/plans/2026-12-04-ad-test.md`.

- Inputs (`AdTestInputsSchema`): goal (`clicks | sign_ups | purchases`), 2 to 20 ads (image, video script or text;
  headline, body, offer, CTA, script, `imageAssetId`), optional brand, up to 5 competitor notes, up to 6 segments, up to
  8 interview questions, 10 to 50 personas, groups of 4 to 6, 1 to 3 discussion rounds. The shared layer sees the ads
  as options (`panelView`: names only, never copy).
- Shared layer plug-in: `registerModelProfile("ad_test", { estimate: estimateAdTest, panel: { min: 10, max: 50 }, maxRounds: 3 })`
  in `products/prove/research/ad-test.ts`. The layer prices it, shows "up to N credits", holds and refunds.
- Images: `uploadAdImage(actor, meta, { bytes })` → `assetId`. PNG, JPEG or WebP by magic bytes, 1.5 MB each, 200 MB
  per business, encrypted with the business's key, stored in the private R2 bucket (binding `AD_IMAGES`) or, without
  it, in `research.ad_assets` (local and tests). Deleted 90 days after last use (`purgeAdImages`, on the cron).
  `createExperiment` refuses an image id that isn't the business's own.
- Engine: the adapter sends the approved persona records (by key), the evidence (no links), the protocol settings and
  `limits.max_tokens = plan.limits.maxTokens`, then each image as `PUT /runs/{id}/assets/{n}`. It returns the result and
  the scenario's transcript, which the layer checks against the protocol.
- Guard: ad text, brand, competitor notes, questions, persona fields and evidence snippets are neutralised before they
  leave (`ad-guard.ts`, adapter) and fenced again by the scenario; rewrites that add links, emails, phone numbers, tags
  or instructions are dropped.
- Result: the standard ResearchResult plus `adTest` (ranked ads with six dimensions and an objection rate, strengths,
  weaknesses, top objections and movement in discussion; segment differences; up to 3 rewrites; a shortlist of 2 to 3).
  Overall scores and ranks are recomputed on our side from the per-dimension scores with `GOAL_WEIGHTS`.
- Engine side: `engines/tinytroupe/service/scenarios/ad_test` (scenario `ad_test`).

Optional fields (older results stay valid without them): per persona `segment`, `initialStance`, `reasoning` and
`interview`; per recommendation `lever` (message, offer, price, feature, audience, timing) and `proposal`; and
`opinionShift`, counts per stance for each round (2 to 20 entries; the Reaction model gives one per round).

## Results, desired outcomes and persona chat

Screens: `/marketing/experiments/[id]/results` (plus `/results/print` for the PDF export) and `/marketing/experiments/[id]/outcome`.
Module calls: `resultsPage`, `followUp`, `recordExport`, `startOutcome`, `approveRound`, `stopOutcome`, `getOutcome`,
`askPersonas`, `listChats`. Tables in migration 0042: `outcome_goals`, `outcome_rounds`, `outcome_variants`,
`persona_chats`. A desired outcome tests one run per change, up to 3 changes a round, and stops when the target is met,
when the best result gains under 2 points two rounds running, or at the plan's round limit (3 for now). Each round shows
an "up to N credits" estimate and only runs when a marketing lead accepts it.

Credits: each round's estimate is the shared research layer's estimate for one run of the base experiment, times the
changes ticked. A variant reuses the base run's evidence and approved focus group, so it goes straight to running, and
its credits are held and refunded like any run (`variantRunCredits`, `queueVariantRun`). Rounds pass the Marketing
department's budget gate. A persona-chat question costs one credit per persona asked, charged when asked and refunded
if it can't be answered. Still a stand-in in `products/prove/research/ports.ts`: the plan's limit on rounds (3 for every plan).

## Marketing budget

`run` checks the marketing department's monthly budget (`marketing.checkRunBudget`). Over it, a member's run files an
`over_budget_run` approval and returns `{ ok: false, field: "budget" }` without holding credits; once a lead approves, running
again with the same estimate goes through. The owner is never stopped. Held credits are recorded as department spend and
anything handed back (unused, failed, cancelled) comes off it.

## Not built yet

The engine-side Reaction and Market scenarios (second PR, after the engine services exist), research screens, a live persona writer (the demo writer is deterministic), and mapping `buyerProfile` onto prospect search filters (the sales hand-off).

## AI simulation disclaimer

- `createExperiment`, `prepare` and `run` refuse with `{ ok: false, field: "consent" }` until the signed-in person has accepted the
  current disclaimer version (per person, per business). Send them to `/app/research/consent?next=<this page>`.
- Wording and version: `products/prove/disclaimer/text.ts`. Changing the agreed wording needs a new version and fingerprint
  (`products/prove/disclaimer/fingerprint.ts`); a new version asks everyone to accept again.
- Screens use `components/research/Disclaimer.tsx`: `SimulationNotice` (top of results) and `SimulationFooter` (bottom),
  `SimulatedLabel kind="persona"` on persona cards and quotes, `SimulatedLabel kind="sales"` on buyer profiles and
  playbooks sent to sales, `OutcomeCaveat` in desired-outcome mode.
- Exports: `withDisclaimer(html)` for shared links and HTML-to-PDF, `disclaimerText("short" | "full")` for other PDF
  renderers. products/prove/tests/disclaimer/screens.test.tsx fails if a research file named `*export*`, `*pdf*` or `*share*` doesn't
  import the disclaimer.
