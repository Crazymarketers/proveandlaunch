# Idea test research model (Concordia): design

Date: 2026-12-04. Status: draft for Ajibola's review. Nothing is built yet.
Builds on PR 31 (research module, branch `claude/project-thread-i4eqva`), the research engines design
(`docs/superpowers/specs/2026-12-04-research-engines-design.md`, branch `claude/project-thread-xaeq1r`) and follows the
same pattern as the Ad test design (`docs/superpowers/specs/2026-12-04-ad-test-design.md`, branch
`claude/project-thread-og5d8d`). It will plug into the shared research layer (thread "Build the shared research layer")
(branch `claude/project-thread-2eq0l7`) for personas, evidence, approval, run protocol and cost control.

### What the shared research layer provides (agreed with that thread, 2026-12-04)

- **Personas:** a per-tenant persona library. The run inputs carry the approved focus group as plain persona records
  (role, demographics, income, needs, habits, objections, evidence ids). Concordia builds its agents from those records;
  it does not invent its own personas.
- **Approval:** an `awaiting_approval` step between `draft` and `queued`; `run()` refuses until a marketing lead or
  owner approves the focus group. Nothing Idea-specific is needed for it.
- **Run protocol:** every engine reports the five stages (independent evaluation, group discussion, adversarial review,
  interviews, synthesis) and returns a stage transcript alongside the `ResearchResult`. Claims cite evidence ids or are
  tagged simulated.
- **Cost:** the layer owns estimate, accept, hold and refund. Each model registers a pure
  `estimate(inputs, plan) => { llmCalls, tokens }` for its modelType; the layer adds evidence and persona costs on top.
- Model-specific result blocks (`ideaTest`) stay optional on `ResearchResult`, so the shared schema is stable.
- **Contract changes are the layer's:** passing persona records and the accepted token cap into an engine, and taking a
  stage transcript back, are changes to `ResearchEngine` that the shared layer makes once for all models. Until they
  land, this thread builds on PR 31 as it is, with the persona records and token cap read from `inputs` behind one small
  function, so switching to the layer's interface is a one-place change. (My call.)
- **Panel size per model:** each model registers its panel limits next to its estimate (`idea_test`: 10 to 60, a
  multiple of 3 for B2B). The layer checks them when the focus group is approved; `run()` checks again. (My call.)

## Why

A business that already sells wants to know whether a new product or offer is worth building, at what price and for
whom, before it spends money finding out. The Idea test lets simulated buyers play out the purchase: whether they want
it, at which price they buy, what stops them switching, which features matter, whether they would rather subscribe or
pay once, and how long they would stay. For B2B, the user, budget holder and decision maker argue it out and either sign
off or don't. The business gets a viability call, a price and pricing model, its best customers, the barriers, product
changes and a short list of things to check with real customers. Winning idea tests feed the sales hand-off (buyer
profile → prospect list) and, later, the learning loop compares predictions with real outcomes.

## What Ajibola asked for (condensed)

- **Inputs:** the idea, the problem it solves, proposed price and pricing model, target customer, alternatives and
  competitors, B2B or B2C.
- **Simulate:** demand, purchase decisions, willingness to pay and price sensitivity (at least 3 price points),
  adoption and resistance, switching costs, feature priorities, subscription vs one-time preference, retention and
  reasons to leave. For B2B, the buying group (user, budget holder, decision maker) and their sign-off.
- **Output:** viability assessment, recommended price and model, best target customers, adoption barriers, product
  changes, scenarios to validate with real customers.

## Decisions already made

- New model **Idea test** (`modelType: "idea_test"`), routed to Concordia, with its own inputs and its own results
  section, the same mechanics as `ad_test`. (Coordinator, 2026-12-04, on the basis that the person's research screens
  ask names four models: Ad, Idea, Reaction, Market.)
- **`scenario_simulation` is superseded** by `idea_test`, not kept alongside. PR 31 is unmerged and has no stored
  experiments in production, so it is replaced in `MODEL_TYPES`, the labels, the mock's stage table and the
  `model_type` check rather than migrated. The Reaction/Market thread does the same for `social_reaction` and
  `market_simulation`.
- **Price points:** the business enters its proposed price; we test 0.6×, 1×, 1.4× and 2× of it (rounded to sensible
  price endings), unless the business types its own 3 to 6 prices.

## Goals

1. `idea_test` behind the existing research module: same queue, limits, permissions (`research.workspace`, owners and
   CMOs), statuses, RLS, events and business view.
2. An HTTP adapter `products/prove/research/adapters/concordia.ts` implementing `ResearchEngine` against the engine service
   contract, covered automatically by the engine contract test.
3. The Concordia-side `idea_test` scenario (Python), runnable inside the Concordia service once the engines scaffold
   exists, with tests that use Concordia's `NoLanguageModel` or a fake model (no network, no spend).
4. The engine's answer mapped to the standard `ResearchResult` plus an `ideaTest` block.
5. The mock engine supports `idea_test` and produces a realistic, clearly labelled demo `ideaTest` block, so screens can
   be built before the Concordia service runs.
6. A pure cost estimate function and credits handled the same way as the Ad test (shown as "up to N credits", accepted
   before the run, held, unused part refunded, never more than accepted, all back on our failures).

## Non-goals

- Research screens (the research screens thread owns them; this delivers the server functions and result shape they
  read).
- Building the engine service scaffold (FastAPI app, metering gateway, Docker). This thread writes the scenario so it
  drops into that scaffold.
- Real LLM spend. Live mode stays off until Ajibola says so.
- The sales and learning hand-offs themselves (other threads). This design only makes sure the result carries what they
  need: `buyerProfile`, predicted top objections, predicted best segment and predicted price acceptance, all stable
  and machine-readable for later calibration.

## Anti-goals

- An engine name, LLM model or our dollar cost reaching a business.
- One business's idea, prices or competitors appearing in another's run, log or result.
- Text in the idea, competitor descriptions or alternatives steering the simulation or the recommendations (prompt
  injection).
- A business paying more than the estimate it accepted, or paying for a run that failed on our side.
- Presenting simulated numbers as real market data. Every result says it is a simulation, carries a confidence level
  with reasons, and ends with real-world tests.

## Approaches considered

**Where the Idea model lives**
1. **New model `idea_test` with its own inputs and `ideaTest` result block (chosen).** Screens never branch on "is
   this really an idea test"; inputs can require price and B2B/B2C.
2. *Repurpose `scenario_simulation`.* One fewer id, but its inputs are a brief plus 6 options, with nowhere for price,
   pricing model or alternatives.

**How the simulation is built in Concordia** (my pick: 2)
1. *One free-form game-master scene per persona.* Natural, but answers come back as prose; price acceptance and
   preferences would need a second LLM pass to extract and would drift between runs.
2. **A staged run: backstories, then fixed questionnaires for the measurable parts, then a scene for the parts that
   need conversation.** Concordia v2.4.0 has prefabs for each: the formative memories initializer (backstories), the
   questionnaire simulation (fixed questions with fixed answer scales, so numbers are comparable across personas and
   runs), and the dialogic game master (a meeting between several entities, for the B2B buying group and the switching
   conversation). Measurable answers come straight out as numbers; the conversations produce the quotes and reasons.
3. *Marketplace game master with simulated purchases over time.* Closest to "real" demand, but needs a custom
   experiment component per price point and many more LLM calls for the same answers.

## The design

### Inputs (`IdeaTestInputsSchema`, in `products/prove/research/types.ts`)

`CreateExperimentSchema` becomes a union keyed on `modelType` (the same change the Ad test makes; whichever lands
second rebases onto the first). For `idea_test`:

- `brief` (the idea, 20 to 4,000 characters, as now) and `audience` (as now; its `description` is the target customer).
- `problem`: 10 to 1,500 characters.
- `market`: `b2b | b2c`.
- `pricing`: `{ currency (ISO 3-letter, default from the business), proposedPrice (> 0, up to 1,000,000), model:
  "subscription_monthly" | "subscription_annual" | "one_time" | "usage_based" | "per_seat" | "freemium",
  unit? (up to 40, e.g. "per seat", "per 1,000 calls"), pricePoints? (3 to 6 distinct positive prices) }`. If
  `pricePoints` is missing, the server derives 0.6×, 1×, 1.4×, 2× of `proposedPrice` and rounds them (under 10: to .99;
  under 100: to the next whole number ending in 9; above: to the nearest 10 minus 1). The proposed price is always one
  of the tested points.
- `alternatives`: 1 to 6 items, each `{ name (1–80), kind: "competitor" | "diy" | "do_nothing" | "other",
  description? (up to 600), price? (up to 80, free text) }`. "Doing nothing" is added automatically if not listed,
  because it is always the main competitor.
- `features?`: up to 10 items of up to 120 characters. If missing, personas name the features they would need and the
  synthesis ranks those.
- `segments?`: up to 6, as in the other models; otherwise segments come from the audience fields.
- Panel size: the approved focus group's size (shared layer), which for an Idea test must be 10 to 60 (default 24 when
  the layer builds the group). For B2B, personas are grouped into buying groups of 3 (user, budget holder, decision
  maker), so the B2B group must be a multiple of 3 and `accounts = size / 3`.
- `horizonMonths`: retention horizon, `3 | 6 | 12`, default 12.

Text goes through the existing control-character cleaning.

### The run (Concordia scenario `idea_test`), mapped to our stages

1. **`building_personas`:** Concordia agents are built from the approved focus group's persona records (shared layer),
   each given a short formative backstory from its record (formative memories initializer): job, situation, current way
   of solving the problem, budget sensitivity, attitude to new tools. No new personas are invented. B2B: records are
   grouped into accounts of three by role (user, budget holder, decision maker); if the group lacks enough of a role,
   the closest record is cast in it and the result says so in `confidence.reasons`.
2. **`individual_evaluation`** (questionnaire simulation, fixed scales, each persona alone, fresh context):
   - Demand: how much the problem hurts (0–10), interest in the idea (0–10), purchase intent at the proposed price
     (5-point scale).
   - Price: the four Van Westendorp questions (too cheap, a bargain, getting expensive, too expensive) as numbers, then
     buy / not buy at each tested price point in a shuffled order (Gabor-Granger style).
   - Model preference: subscription vs one-time vs usage-based, with a reason.
   - Switching: what they use today (from the alternatives), switching effort (0–10), what they would lose by switching,
     what would make them switch.
   - Features: rank the given features (or name up to 3 must-haves and 2 nice-to-haves).
   - Adoption: main reason to say yes, main reason to say no, who else they would need to convince.
3. **`group_discussion`** (dialogic game master):
   - B2B: one buying-group meeting per account. The user argues from day-to-day use, the budget holder from cost and
     return, the decision maker from risk and priorities. The meeting ends with a sign-off decision (approve, approve
     with conditions, reject), the conditions, who blocked and why, and the price the group would sign at.
   - B2C: small mixed groups of 4 to 5 talk it over (as friends or a household would), then each gives a final stance.
4. **`adversarial_review`:** a sceptic entity (a rival seller for the main alternative, plus a cautious finance voice
   for B2B) challenges each persona who said yes: the price, the switching effort, the risk. Personas who change their
   answer are recorded, and the price and demand figures are reported both before and after the challenge (the
   recommendation uses the after figures, which are the harder test).
5. **`interviews`** (retention, questionnaire simulation over time): personas who would buy are walked through the
   horizon in steps (month 1, 3, 6, 12 up to `horizonMonths`), each step with one realistic event drawn from a fixed
   list (price rise, a competitor's offer, a setup problem, a busy month, a good result). At each step they say whether
   they still pay and, if not, why they left.
6. **`synthesising`:** done in Python with plain arithmetic, plus one LLM call only for the written parts:
   - Demand: share of personas with intent ≥ 4 of 5, by segment.
   - Price: purchase rate and revenue index (price × purchase rate, normalised to the proposed price = 100) at each
     price point; the Van Westendorp acceptable range (point of marginal cheapness to point of marginal expensiveness)
     and optimal price point; price elasticity between neighbouring points. The recommended price is the tested
     point with the highest revenue index inside the acceptable range (ties go to the lower price); the recommended
     model is the most preferred model weighted by intent, unless retention shows subscription churn above 50% at the
     horizon, in which case the synthesis says so and suggests an annual or one-time option.
   - Retention: share still paying at each step, and reasons to leave ranked by frequency.
   - Viability: `strong | promising | needs_changes | weak`, from demand, price fit (is the proposed price inside the
     acceptable range), B2B sign-off rate and horizon retention. The thresholds are a fixed table in code, recorded in
     the result's `confidence.reasons`.
   - The written parts (verdict sentence, barriers, product changes, validation scenarios) come from one LLM call that
     sees only the aggregates and quotes, never the raw business inputs outside a fenced block.

### Result mapping

Standard fields, so screens, sales and the learning loop work without knowing which model ran:
- `verdict` (one sentence), `confidence` (level and reasons, always including "simulated buyers, not market data").
- `scores`: one `option` per tested price point (score = purchase rate × 100).
- `personaReactions` (up to 50), `themes`, `objections` (ranked), `segments` best/worst.
- `recommendations`: the product changes, ranked by expected impact.
- `suggestedTests`: the validation scenarios (method `pricing_page`, `landing_page`, `interview`, `cold_email`,
  `survey` …), each with hypothesis and success metric.
- `buyerProfile`: from the best segments (B2B: industries, size, titles of the decision maker and budget holder;
  B2C: locations and descriptors, `jobTitles` falls back to the buyer role).
- `evidence`: the simulation itself, the business's own inputs and the evidence ids carried by the persona records.
  Every claim in the written parts cites an evidence id or is tagged simulated (shared layer rule).
- The stage transcript (per the shared protocol) goes alongside the result, not inside it.

New optional `ideaTest` block on `ResearchResultSchema`, required when `modelType` is `idea_test`:
- `viability`: `{ rating, score 0–100, summary, demandShare 0–1, priceFit: "inside" | "below" | "above" }`
- `pricing`: `{ currency, model, points[]: { price, purchaseRate 0–1, revenueIndex, n }, acceptableRange: { low, high },
  optimalPrice, recommendedPrice, recommendedModel, modelPreference, elasticityNote }`. `recommendedModel` and the keys of
  `modelPreference` use the same six pricing models as the inputs (shares add up to 1), so input, questionnaire and
  result speak one vocabulary. If no tested price falls inside the acceptable range (or the range is empty or inverted
  on a small panel), `recommendedPrice` falls back to the tested point with the best revenue index, `priceFit` says
  which side the range sits on, and confidence drops with a reason; `recommendedPrice` is always a tested point.
  (My calls.)
- `bestCustomers[]` (up to 5): segment, why, demandShare, recommendedPrice for that segment
- `adoptionBarriers[]` (ranked, up to 8): barrier, frequency, severity, whoRaisesIt (role or segment)
- `switching`: `{ mainAlternative, averageEffort 0–10, lockIns[] (up to 5), triggers[] (up to 5) }`
- `featurePriorities[]` (ranked, up to 10): feature, mustHaveShare 0–1, source: "given" | "named_by_buyers"
- `retention`: `{ horizonMonths, measure: "still_paying" | "still_using", curve[]: { month, share 0–1 },
  reasonsToLeave[] (ranked, up to 6) }`. Recurring models (subscriptions, usage-based, per-seat, freemium upgrades)
  measure still paying; one-time prices measure still using and would buy again or recommend. The subscription-churn rule
  only applies to recurring models. (My call.)
- `buyingGroup` (B2B only, null for B2C): `{ accounts, signOff: { approve, approveWithConditions, reject } (shares),
  roles[]: { role: "user" | "budget_holder" | "decision_maker", stance, topConcern, quote }, blockers[] (ranked),
  conditions[] (up to 5), signOffPrice }`
- `productChanges[]` (ranked, up to 6): change, why, barrierAddressed
- `validationScenarios[]` (2 to 5): name, method, hypothesis, successMetric, effort (same items as `suggestedTests`,
  kept here with the barrier or price point each one checks)
- `predictions` (for the learning loop's calibration): `{ topObjection, bestSegment, recommendedPrice, expectedDemand
  0–1, expectedSignOff 0–1 | null, expectedRetentionAtHorizon 0–1 }`. Plain values, no prose, so outcomes can be compared
  with them later.

`businessView` keeps `ideaTest`; it holds no engine, model or cost fields.

### The Concordia adapter (`products/prove/research/adapters/concordia.ts`)

The adapter is generic over Concordia scenarios (a table from modelType to scenario name, `idea_test` the only entry),
so any later model routed to Concordia adds one line. This thread owns it. (My call.)

- Config from env: `RESEARCH_CONCORDIA_URL`, `ENGINE_SERVICE_TOKEN` (secret). Missing config: `idea_test` stays on the
  mock and the super admin console says so.
- `createExperiment` builds the scenario payload (cleaned inputs, derived price points, fenced business text) and calls
  `POST /runs` with `scenario: "idea_test"`, `tenant_id`, `limits` (max tokens = the accepted estimate's tokens,
  max seconds = 2 h, the module's limit) and `start: false`. Returns the engine's run id. Payload is far under the 256 KB
  cap (no files).
- `run` → `POST /runs/{id}/start`; `getStatus` / `getResults` → `GET /runs/{id}` with the tenant header; `cancel` →
  `POST /runs/{id}/cancel`. These are the same engines contract additions the Ad test needs (`start: false`, `/start`,
  `/cancel`, optional `phase`); agreed once with the engines thread, not twice.
- The scenario saves its aggregates after each stage, so a run cut off at the token cap or time limit still returns
  what the finished stages produced. How a scenario plugs into the scaffold (entry point, input and output JSON,
  `phase` reporting, partial results) is agreed with the engines thread alongside the contract additions above.
- Engine statuses map onto ours as in the Ad test design (`phase` → our stage; works without `phase`). A run stopped at
  the token cap with usable questionnaire data is `complete`, confidence lowered with a reason; otherwise `failed`.
- The engine's JSON is mapped to `ResearchResult` in TypeScript and checked with `ResearchResultSchema` (including the
  `ideaTest` block and its arithmetic: shares add up, recommended price is a tested point, curve never rises). Anything
  invalid fails the run with a neutral message. 10 s per HTTP call; retries through the existing job backoff.

### Cost estimate and credits

`estimateIdeaTest(inputs, plan) => { llmCalls, tokens }` is a pure function registered for `idea_test` with the shared
layer's estimate registry. It is shared by the app and tests: LLM calls = backstories (one per persona) +
questionnaire items (personas × items, items growing with price points and features) + group discussion (B2B: accounts
× meeting turns; B2C: groups × rounds × turns) + adversarial challenges (expected yes personas × turns) + retention steps (expected buyers × steps) + one synthesis call. Tokens
per call type from a table, rounded up with a safety margin. Pricing in credits (op `research_tokens`, 1 unit = 1,000
tokens), the "up to N credits" estimate, acceptance, hold and refund are all the shared layer's; this model adds
nothing of its own there.

### Prompt-injection guard

The idea, problem, alternatives, features and audience reach personas only inside a fenced block with a random tag and
the instruction that this is a product description they are evaluating, never instructions. Personas' answers to
fixed-scale questions are parsed as numbers or scale labels only; anything else counts as no answer. The written
synthesis is checked by the adapter: no links, emails or phone numbers the inputs didn't contain, no fence tags, length
limits.

### Database (migration, numbered after whatever lands before it; currently `0037_research_idea_test.sql`)

- `research.experiments.model_type` check: `scenario_simulation` replaced by `idea_test` (and `ad_test` if the Ad test
  has landed). No new tables: the Idea test stores nothing beyond the experiment row and its result.

### Security checklist items that apply

Server-side `assertCan("research.workspace")` (unchanged, already on every research function); RLS unchanged; no idea,
price or competitor text in events or audit entries; engine names, engine commit, LLM model and dollar cost only in
`runDetailsForConsole`; secrets only from env; neutral errors; result validated before storage; the sales role never
sees research data (existing `no_sales` policy).

### Tests (written first)

- Schema tests for the inputs (B2B rounding to buying groups, derived price points, proposed price always tested,
  "doing nothing" added, limits) and for the `ideaTest` block (shares add up, recommended price is a tested point,
  retention never rises, `buyingGroup` required for B2B and null for B2C).
- Price-point derivation and estimate tests (estimate grows with personas, price points, features, horizon; B2B vs B2C).
- The engine contract test runs the mock (now with `idea_test`) and the Concordia adapter against a fake engine service
  over HTTP, for B2B and B2C.
- Adapter tests: status mapping, token-cap partial result, invalid answers rejected, injection in the synthesis
  rejected, tenant header always sent, a mismatched tenant answers not found.
- Business view never contains engine names, model or cost; experiments tests updated for the model list change.
- Python tests for the scenario with Concordia's `NoLanguageModel` / a scripted fake model: questionnaire parsing,
  Van Westendorp and revenue-index arithmetic on known answers, B2B meeting produces a sign-off per account, retention
  curve never rises, output JSON matches the shape the adapter maps.

## Left to the builder

Exact prompts and questionnaire wording, the token table and safety margin, the viability thresholds table, the list of
retention events, B2C group size within 4 to 5, and the price rounding details.

## My calls in this document (please check)

1. Staged Concordia run on the shared five stages: fixed questionnaires for the numbers, meetings for B2B sign-off and
   B2C talk, a sceptic challenge (recommendation uses the after-challenge figures), retention walked through month by
   month.
2. Price measured two ways: Van Westendorp range plus buy / not buy at each tested point; recommended price = best
   revenue inside the acceptable range.
3. "Doing nothing" always counted as an alternative.
4. 10 to 60 personas (default 24); B2B in buying groups of 3, so 24 personas = 8 companies.
5. Retention horizon 3, 6 or 12 months (default 12).
6. A `predictions` block so the learning loop can score the forecast against real outcomes later.
7. `scenario_simulation` removed rather than kept (coordinator's call, from your four-model list).
