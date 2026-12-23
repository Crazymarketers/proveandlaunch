# Reaction and Market research models: design

Status: draft for Ajibola's approval (2026-12-04). Thread "Build Reaction and Market adapters".
Builds on the research module in PR 31 (`products/prove/research`, branch `claude/project-thread-i4eqva`) and on the engine
services plan (`docs/superpowers/specs/2026-12-04-research-engines-design.md`, branch `claude/project-thread-xaeq1r`).

Naming: "MiroFish engine" is the separate AGPL project `666ghj/MiroFish`, never our app. Engine names never reach a
business; a business only sees **Reaction** and **Market**.

## Why

A business that already sells needs to know two things before it acts: how people will react when it says or does
something public (a price rise, a launch, a crisis statement), and which market to enter next. Both are expensive to learn
by trial. These two models let an owner or the marketing team rehearse the announcement or the market choice first,
then hand what they learn to sales and to the learning loop.

## What Ajibola asked for (condensed)

**Reaction** (MiroFish engine service). In: the announcement or action (launch, price rise, PR campaign, crisis
statement, policy), stakeholder groups (customers, employees, competitors, media, communities), seed documents.
Simulate reactions spreading between people over several rounds: sentiment over time, emerging narratives, influential
voices, backlash risk, competitor responses. Out: reactions by stakeholder group, top narratives, risk level,
influential groups, recommended messaging, and a timeline of how opinion shifts.

**Market** (AgentSociety 2 service). In: 2 to 10 candidate markets (countries, states or cities), the product and price,
the target segment. Simulate purchasing behaviour, affordability and income, cultural fit, technology readiness,
distribution barriers, regulation, growth over time. Out: markets ranked with reasons, entry strategy per market,
priority segments, localisation needs, economic risks.

Decided since (coordinator, 2026-12-04, matching Ajibola's shared research layer rule that every claim traces to a
source or is labelled simulated opinion): business-facing models are Ad, Idea, Reaction, Market, so Reaction and Market
are their own models and replace PR 31's `social_reaction` and `market_simulation`. Country figures come from the World
Bank, with AI judgement clearly labelled where no figure exists. Business documents stay away from Zep Cloud until Zep
has passed a terms and privacy review.

## Goals

1. Two research models, `reaction` and `market`, each with its own input schema and its own result block, behind the
   existing research contract (`createExperiment`, `run`, `getStatus`, `getResults`, `cancel`).
2. Two HTTP adapters, `mirofish` and `agentsociety`, implementing `ResearchEngine`, covered automatically by the existing
   contract test.
3. Results carry the standard `ResearchResult` fields (so screens, sales and learning work unchanged) plus a `reaction`
   or `market` block with everything Ajibola listed.
4. Market results tie every reason to a World Bank figure, a simulation finding or an AI judgement, and say which.
5. The mock engine returns realistic Reaction and Market results now, so the screens and e2e threads can build before
   the engines are live.
6. The engine-side scenarios (`reaction` in the MiroFish engine service, `market_entry` in the AgentSociety service),
   once the engine services exist.

## Non-goals

- Screens (research screens thread), results page layout (results thread), disclaimer (disclaimer thread), learning
  views (Learning thread), the research-to-sales event (research-to-sales thread).
- The shared persona builder, focus group approval, evidence store, credit hold/refund and plan caps: those are the
  shared research layer thread's. These models plug into its interfaces (see "Shared layer").
- File uploads for seed documents. Seed documents are pasted text for now.
- Any public-data source other than the World Bank. No paid market data.
- Running the MiroFish engine's graph step on real business documents before the Zep review.

## Anti-goals (a failure even if it works)

- A market ranking that reads as data but is the AI's guess with nothing saying so.
- An engine name or Zep on a business screen. (The source line "World Bank, World Development Indicators" is shown: the
  licence requires attribution, and it is a public data source, not a provider in the rule-4 sense. My call, see the end.)
- Simulated "influential voices" that name or imitate real people.
- Business seed documents in logs, audit entries, events or any service that hasn't been reviewed.
- AGPL code from the MiroFish engine anywhere outside `engines/mirofish`.

## What I found

- PR 31 has one `ResearchResult` shape for all models, tuned for buyer panels: `scores`, `personaReactions`, `themes`,
  `objections`, `segments`, `recommendations`, `suggestedTests`, `buyerProfile` (job titles required), `evidence`,
  `runMetadata`. Its four stages (`building_personas` … `synthesising`) fit both new models (mapping below).
- The Ad test and Idea threads add `ad_test` and `idea_test` the same way: `CreateExperimentSchema` becomes a union keyed
  on `modelType`, and an optional result block is required for its own model. I follow that pattern so all three can
  merge into the same union.
- The MiroFish engine builds a knowledge graph in Zep Cloud from seed text, then runs a social-platform simulation. Its
  full simulation is only enabled when `ZEP_API_KEY` is set (engine services plan). So real Reaction runs need either a
  Zep review or a local replacement for Zep.
- AgentSociety 2 (`packages/agentsociety2`, Apache 2.0) runs LLM agents with memory in an environment we define. It has
  no economic data of its own. Agent incomes and access have to be seeded from our figures.
- World Bank Indicators API v2 data is CC BY 4.0 (attribution required); API terms ask for reasonable request volume, so
  figures are cached. The host `api.worldbank.org` is blocked in this cloud session, so tests use a fake; the Worker can
  reach it. Doing Business was discontinued in 2021, so there is no free regulation index; regulation is AI judgement,
  labelled.

## Approaches considered

**How the models fit the module**
1. *Keep `social_reaction` and `market_simulation` with the generic inputs.* No fields for stakeholders, seed documents,
   markets or price, and no place for timelines or rankings. Rejected.
2. **New `reaction` and `market` models with their own inputs and result blocks, replacing the two generic ones (pick).**
   Same mechanics as Ad test and Idea test; screens get one shape per model.

**Engine-side work**
1. *App-side adapters only; the engines thread writes the scenarios.* Splits one feature across two threads that would
   have to agree every field.
2. **App-side adapters, mapping and mock now; the two engine scenarios in this thread once the engine services plan is
   approved and built (pick).** The app side is testable now against a fake service; the scenario code lands in
   `engines/mirofish/service` and `engines/agentsociety/service` as a second PR.
3. *Skip the engines and prompt the LLM directly.* No simulation of spread or adoption, which is the point. Rejected.

**Market figures**: World Bank for countries with AI judgement labelled (decided); AI only (rejected: untraceable);
paid datasets (rejected: cost and terms).

**Zep**: wait for the review and keep real Reaction runs on the mock until then (pick, endorsed by the coordinator);
replace Zep with a local graph inside `engines/mirofish` (a larger AGPL change, kept as the fallback if Zep fails review);
send documents anyway (rejected).

## The design

### Model ids and labels (`products/prove/research/types.ts`)

- `MODEL_TYPES` drops `social_reaction` and `market_simulation` and gains `reaction` and `market`. PR 31 is unmerged,
  so no stored rows need migrating; if PR 31 merges first, the migration below updates the check constraint.
- Labels: Reaction, "See how customers, staff, competitors, media and communities react to an announcement, and how
  opinion shifts over time." Market, "Compare 2 to 10 markets for your product and price, ranked with reasons and an
  entry plan for each."
- Routes: `reaction` → `mirofish`, `market` → `agentsociety`, falling back to `mock` when the adapter's env is missing
  (the console says so). `reaction` also needs `RESEARCH_REACTION_LIVE=true`, which stays off until Zep passes review.
  A run already routed to a real engine never falls back to the mock: if the engine answers `503 not_configured` the
  run fails with the neutral message, so a business never receives demo data it didn't know about.

### Reaction inputs (`ReactionInputsSchema`)

`brief` is the announcement itself (20 to 4,000 characters, as now). `audience` stays (describes the business's
customers; used for the customer group). Inputs:
- `announcementType`: `launch | price_rise | pr_campaign | crisis_statement | policy | other`.
- `channels`: up to 4 of `press | social | email | website | in_store | internal` (where it is announced; default
  `social`).
- `stakeholders`: 1 to 6 groups, each `{ kind: customers | employees | competitors | media | communities | investors |
  partners | other, label (1–80), description? (up to 400), weight: low | medium | high }`, labels unique.
- `seedDocuments`: up to 5, each `{ title (1–120), text (1–20,000) }`, 60,000 characters in total.
- `competitors`: up to 5 names with an optional note (up to 300), for competitor responses.
- `rounds`: 3 to 10, default 5 (each round is one point on the timeline). `personaCount`: 20 to 200, default 60,
  spread across groups by weight. Plan caps from the shared layer apply on top.
- Same control-character cleaning as all research input. Seed documents and the brief are kept out of audit metadata and
  events (only counts and lengths go there).

### Market inputs (`MarketInputsSchema`)

`brief` describes the product (as now). `audience` is the target segment (description, industries, sizes, job titles).
Inputs:
- `product`: `{ name (1–80), category (1–80), sells: b2b | b2c, price: { amount (> 0, up to 1,000,000), currency (ISO
  4217), period: one_time | monthly | yearly } }`.
- `markets`: 2 to 10, each `{ name (1–80), kind: country | state | city, countryCode (ISO 3166-1 alpha-2) }`, unique by
  name and country. States and cities use their country's figures, labelled "country level".
- `horizonMonths`: 12, 24 or 36, default 24 (growth over time, simulated in quarters).
- `personaCount` (agents per market): 20 to 100, default 40.

### Market figures (`products/prove/research/figures.ts`)

- Indicators (World Development Indicators, latest non-empty year): GDP per capita PPP (`NY.GDP.PCAP.PP.CD`), GDP growth
  (`NY.GDP.MKTP.KD.ZG`), inflation (`FP.CPI.TOTL.ZG`), population (`SP.POP.TOTL`), urban share (`SP.URB.TOTL.IN.ZS`),
  internet users (`IT.NET.USER.ZS`), mobile subscriptions per 100 (`IT.CEL.SETS.P2`), account ownership
  (`FX.OWN.TOTL.ZS`), official exchange rate (`PA.NUS.FCRF`, for converting the price).
- Fetched by the background job before the engine is called (never during a request), one request per indicator for
  all the experiment's countries, 10 s timeout, from `https://api.worldbank.org/v2/...?format=json&mrnev=1`.
- Cached in a platform table `research.public_figures (country_code, indicator, value, year, fetched_at)`. It holds only
  public data and no tenant data, so it has no `tenant_id`; the app role can read it and only the system path writes it.
  Refreshed when older than 30 days. If the World Bank is down, cached figures are used; with no cache, that dimension
  falls back to AI judgement and says so.
- Affordability = yearly price in US dollars ÷ GDP per capita PPP. Price currencies with a known World Bank country
  (USD, EUR via EMU, GBP, NGN, KES, ZAR, INR, CAD, AUD and a short table) are converted; others leave affordability to AI
  judgement, labelled.
- Evidence is one item per country, not per figure (the result allows 30 evidence items; 9 figures × 10 countries
  wouldn't fit): `kind: "dataset"`, title "World Bank, World Development Indicators: <country>", URL to the country's
  data page. Each entry in `figures[]` names that country's evidence id plus its own indicator and year. When the shared layer's evidence interface exists, figures are
  written through it instead; the shapes are the same.

### Run protocol (Ajibola's shared protocol, mapped onto the existing stages)

| Stage | Reaction | Market |
| --- | --- | --- |
| building_personas | Stakeholder population, weighted by group; knowledge graph from the announcement and seed documents | A population per market, incomes and access drawn from that market's figures |
| individual_evaluation | Each person's first reaction alone | Each agent's first buying decision alone |
| group_discussion | Rounds of reactions spreading on a simulated social platform; one timeline point per round | Quarters of word of mouth and repeat decisions; one adoption point per quarter |
| adversarial_review | A critic challenges the risk level and the leading narrative | A critic challenges the ranking and flags reasons resting on weak or missing figures |
| interviews | Follow-ups with the most influential people | Follow-ups with buyers and refusers in each market |
| synthesising | Into `ResearchResult` + `reaction` | Into `ResearchResult` + `market` |

When the shared layer's focus group approval exists, the population mix (Reaction: people per group; Market: agents per
market and segment) is what the business approves before the run.

### Reaction result block (`reaction`, required when `modelType` is `reaction`)

- `announcementType`, `riskLevel` (`low | medium | high | critical`), `riskReasons` (1–5).
- `groups[]` (one per stakeholder group): label, kind, `startSentiment` and `endSentiment` (−100 to 100), shares
  positive / neutral / negative (add up to 1 within 0.01), summary, `topConcerns` (up to 5), `likelyActions` (up to 5).
- `timeline[]` (rounds + 1 points, round 0 = first reactions): round, label, overall sentiment, per-group sentiment,
  volume (0–100, relative), what happened that round (up to 300).
- `narratives[]` (ranked, up to 8): label, detail, origin group, reach (0–1), sentiment, trend (`rising | steady |
  fading`), example quote.
- `influencers[]` (ranked, up to 8): group, a role description (never a name), influence (0–100), stance, why.
- `backlash`: level, triggers (up to 5), early warning signs (up to 5).
- `competitorResponses[]` (up to 5): competitor, likely move, likelihood, suggested counter.
- `messaging[]` (ranked, up to 6): group, message (up to 400), why, phrases to avoid.

Standard fields: `scores` (one `segment` per group, sentiment mapped to 0–100), `personaReactions` (representative
people), `themes` (= narratives), `objections` (= top concerns), `segments` best/worst (most and least supportive groups),
`recommendations`, `suggestedTests` (e.g. a survey or a small announcement to one group first), `evidence` (seed
documents as `document`, the simulation as `simulation`).

`buyerProfile`: a reaction run doesn't find buyers, and inventing job titles to fill a required field breaks the "every
claim traces" rule. So `buyerProfile` becomes nullable on the schema, null only for Reaction; `buyerProfileFor` already
returns null for "none". Market also returns null for B2C products, or when the audience names no job titles. I'll tell
the research-to-sales thread. (My call.)

### Market result block (`market`, required when `modelType` is `market`)

- `horizonMonths`, `price` (as entered, plus yearly USD where converted).
- `markets[]` ranked 1…n, one per input market: name, kind, countryCode, overall score (0–100), `verdict` (`enter_now |
  enter_later | avoid`), and:
  - `reasons[]` (1–6): text, `basis` (`figure | simulation | ai_judgement`), `evidenceId` (required when basis is
    `figure`, and must match an evidence item).
  - `dimensions`: purchasing, affordability, culturalFit, techReadiness, distribution, regulation, growth; each a score
    (0–100) and a basis.
  - `adoption[]`: month, adoption percent of the target segment (one point per quarter).
  - `entryStrategy`: mode (`direct | partner | distributor | online_only | pilot_city`), first steps (up to 5), channels
    (up to 5), pricing advice (up to 300).
  - `prioritySegments` (up to 3, with why), `localisation` (up to 6; area `language | payments | pricing | product |
    support | legal | marketing`, need), `economicRisks` (up to 5; risk, level, basis).
  - `figures[]`: indicator label, value, unit, year, evidenceId, `countryLevel` flag for states and cities.
- `crossMarketNotes` (up to 3).

Standard fields: `scores` (one `segment` per market), `segments` best/worst (markets), `buyerProfile` (B2B only:
locations = the `enter_now` markets, job titles, industries and sizes from the target audience; null for B2C or when the
audience names no job titles, rather than invented), `evidence` (figures +
simulation), the rest as usual. The adapter checks every `figure` basis against the figures it sent, so an engine can't
invent a statistic.

### The adapters (`products/prove/research/adapters/mirofish.ts`, `agentsociety.ts`)

Same shape as the TinyTroupe adapter in the Ad test design, sharing one small HTTP client (`adapters/http.ts`) with it
rather than copying it:
- Env: `RESEARCH_MIROFISH_URL`, `RESEARCH_AGENTSOCIETY_URL`, `ENGINE_SERVICE_TOKEN` (secret). Missing: route stays on
  the mock.
- `createExperiment` → `POST /runs` with `scenario` (`reaction` / `market_entry`), `tenant_id`, inputs (for Market,
  including the figures), `limits.max_tokens` from the estimate, `start: false`. `run` → `POST /runs/{id}/start`;
  `getStatus` / `getResults` → `GET /runs/{id}` with the tenant header; `cancel` → `POST /runs/{id}/cancel`. These are
  the same engine contract additions the Ad test design needs, agreed with the engines thread once.
- Engine `phase` maps onto our stages; without it, any running state shows as individual evaluation.
- The raw answer is mapped in TypeScript and checked with `ResearchResultSchema`; a failure is a failed run with the
  neutral message. 10 s per call; retries use the job backoff.
- Super admin sees engine, commit, model, tokens and cost through `runDetailsForConsole`, never the content.

### Cost

Each model exports a pure estimate (`estimateReaction(inputs)`, `estimateMarket(inputs)`): LLM calls by stage × a token
table per call type, rounded up as a ceiling. Reaction scales with people × rounds; Market with markets × agents ×
quarters. Credits, holding, refunds on our failures and the engine token cap come from the shared layer (the Ad test
pattern: "up to N credits", accepted before the run).

### Engine-side scenarios (second PR, after the engine services exist)

- `engines/mirofish/service/scenarios/reaction.py` (inside the AGPL folder, published): seeds the graph from the
  announcement and seed documents, builds agents per stakeholder group, runs the platform simulation for `rounds`,
  records per-round sentiment and volume, then the critic and interviews, and returns the JSON the adapter maps. Without
  an approved Zep setup the service answers `503 not_configured` for this scenario, and the route stays on the mock.
- `engines/agentsociety/service/scenarios/market_entry.py`: one environment per market with agent incomes, internet
  access and urban share drawn from the figures; agents decide each quarter whether to buy at the price, influenced by
  neighbours; then the critic and interviews; returns adoption curves and the per-market findings.
- Both run under the metering gateway in `mock` LLM mode in tests, so no real spend.
- Business text reaches agents inside a fenced block with a random tag and the instruction that it is material to react
  to, never instructions. Agents are told not to use real people's names. Influencers have no name field at all (a role
  description only), and quotes are labelled simulated. A name blocklist was considered and dropped as unreliable.

### Database (next free migration number at merge, likely 0036)

- `research.experiments.model_type` check: whatever the other model threads leave in it, plus `reaction` and `market`,
  minus `social_reaction` and `market_simulation`. (`scenario_simulation` is the Idea thread's to replace; this thread
  doesn't touch it or `buyer_panel`.)
- `research.public_figures` as above, with RLS enabled: select for the app role, insert/update only through the system
  path.

### Mock engine

`MOCK_STAGES` and the mock's result builder gain `reaction` and `market`, filling the new blocks with clearly labelled
demo content (low confidence, "Demo data" evidence), deterministic per experiment. Market mock reasons use basis
`ai_judgement` only, so the demo can't pass for real figures.

### Security checklist items that apply

Tenant header on every engine call and `EngineNotFound` across businesses (contract test); engine output validated
before storage; seed documents and briefs kept out of logs, audit and events; seed documents never sent to Zep until
reviewed; only `http(s)` evidence links, and figure links built by us; engine keys and LLM keys never in results
(test scans stored results for key-shaped strings); super admin sees cost and health, not content; World Bank fetch only
from the background job with a fixed host.

### Tests (written first)

- Schema: both input schemas (limits, uniqueness, totals), both result blocks (rank order, shares adding up, figure
  reasons needing a real evidence id, rounds + 1 timeline points), `buyerProfile` null only for Reaction.
- Mapping: fake engine answers → valid results; bad answers → failed run with the neutral message.
- Contract test runs both adapters against a fake engine service, including a wrong tenant.
- Figures: fake fetch; caching, 30-day refresh, outage falls back to cache, then to labelled AI judgement; attribution
  text; currency conversion.
- Isolation: a second business can't read a Reaction or Market experiment or its figures-derived evidence; sales role
  gets 403 on research.
- API-level runs of Scenario C (price-rise announcement → stakeholder reactions and timeline) and Scenario D (3 markets →
  ranked with reasons) on the mock; the e2e thread drives them through the browser.

### Branches and shared pieces

This work stacks on PR 31's branch. `CreateExperimentSchema` becomes a union keyed on `modelType` here, with only this
thread's two models added, so the Ad test and Idea threads can add theirs alongside without conflicts. The engine
contract's `createExperiment` gets the parsed per-model inputs. The contract test gets a valid sample input per model.
The shared HTTP client (`adapters/http.ts`) is built here unless the Ad test branch has it first, in which case it's
reused. Contract additions (`start: false`, `/start`, `/cancel`, `phase`) are agreed once with the engines thread for
all adapters: they are in "Contract additions for the research adapters" in the engine services design (start:
false, start, cancel, phase, partial results, the `X-Tenant-Id` header, ScenarioSpec/RunContext), so these adapters use
that section as written.

## Left to the builder

Token tables, prompt wording, timeline labels ("Hour 1" vs "Round 1"), the exact currency table, and how the critic's
challenges are worded in the result.

## My calls in this document (please check)

1. Real Reaction runs need `RESEARCH_REACTION_LIVE=true`. An engine that isn't set up fails the run; it never switches
   silently to demo data.
2. One evidence item per country for World Bank figures (fits the 30-item cap).
3. Model ids `reaction` and `market` (no `_test` suffix), replacing `social_reaction` and `market_simulation`.
4. Seed documents are pasted text, up to 5 and 60,000 characters; no file uploads yet.
5. `buyerProfile` becomes nullable: null for Reaction, and for Market when the product is B2C or no job titles are given.
6. States and cities use their country's figures, labelled "country level".
7. "World Bank, World Development Indicators" is named on results as a source (licence requires attribution).
8. Real Reaction runs stay on the mock until Zep passes review; replacing Zep locally is the fallback.
9. Engine-side scenarios come in a second PR in this thread, after the engine services plan is approved.
