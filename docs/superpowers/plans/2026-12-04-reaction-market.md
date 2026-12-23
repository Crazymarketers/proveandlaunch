# Reaction and Market research models: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the Reaction and Market research models (inputs, result blocks, World Bank figures, mock, HTTP adapters, routing) to the research module.

**Architecture:** Per-model input schemas in a `modelType`-keyed union; optional `reaction` / `market` blocks on `ResearchResult`, required for their own model. Two HTTP adapters share one client and talk to the engine services contract. Market figures are fetched by the background job, cached in a platform table and passed to the engine; never during a request.

**Tech Stack:** TypeScript, zod 4, Postgres RLS, vitest.

**Spec:** `docs/superpowers/specs/2026-12-04-reaction-market-design.md`

## Global Constraints

- Model ids `reaction`, `market`; `social_reaction` and `market_simulation` removed. Labels "Reaction", "Market".
- No engine name, Zep or LLM model in anything a business sees (`businessView`).
- Seed documents and briefs never in logs, audit metadata or events (counts and lengths only).
- Real Reaction runs need `RESEARCH_REACTION_LIVE=true`; a run routed to a real engine never falls back to the mock.
- Market reasons with basis `figure` must cite an evidence id the run's figures produced; the mock uses `ai_judgement` only.
- `buyerProfile` is null only for Reaction, and for Market when B2C or no job titles; required otherwise.
- No real network or LLM in tests (fake fetch, fake engine service).

## Review Focus

1. A market list with the same country twice (e.g. two cities in Kenya): figures fetched once per country; both cities flagged country level.
2. World Bank answers with nulls, an error page, or a non-array body: treated as "no figure", never a crash or a fake number.
3. An engine answer that cites a figure evidence id it wasn't given: run fails as incomplete.
4. Engine `503 not_configured` on start: run fails at once with the neutral message, no retry loop, no demo result.
5. Seed documents near the 60,000-character total: accepted at the limit, refused one over, with the field named.

---

### Task 1: Types (inputs, blocks, nullable buyer profile)

**Files:** Modify `products/prove/research/types.ts`, `products/prove/research/contract.ts`. Test: `products/prove/tests/research/reaction-market-types.test.ts`.

**Produces:** `ReactionInputsSchema`, `MarketInputsSchema`, `ReactionInputs`, `MarketInputs`, `ExperimentInputs = Inputs | ReactionInputs | MarketInputs`, `inputsSchemaFor(modelType)`, `ReactionBlockSchema`, `MarketBlockSchema`, `ResearchResult.reaction?`, `ResearchResult.market?`, `buyerProfile: … | null`. `ResearchEngine.createExperiment(tenantId, modelType, brief, audience, inputs: ExperimentInputs, ctx?: EngineContext)` with `EngineContext = { figures?: CountryFigures[] }`.

- [ ] Tests: input limits from the spec (1–6 unique stakeholders, ≤5 seed docs, 60,000 total, rounds 3–10 default 5, personaCount 20–200 default 60; markets 2–10 unique by name+country, ISO codes, horizon 12/24/36 default 24, personaCount 20–100 default 40); union rejects market inputs on a reaction experiment; result refinements (block required for its model and absent otherwise, ranks, shares sum to 1±0.01, timeline length = rounds+1, figure reasons cite an existing evidence id, buyerProfile null rules).
- [ ] Run, see failures; implement; run green; commit.

### Task 2: World Bank figures

**Files:** Create `products/prove/research/figures.ts`, migration `shared/db/migrations/0039_research_reaction_market.sql` (public_figures + model_type check). Test: `products/prove/tests/research/figures.test.ts`.

**Produces:** `INDICATORS` (the nine codes in the spec), `type CountryFigures = { countryCode; evidence: { id; title; url; kind: "dataset" }; figures: { indicator; label; value; unit; year }[] }`, `loadFigures(countryCodes: string[], o?: { fetch?; now? }): Promise<CountryFigures[]>` (cache read/write through `withPlatform`), `affordability(price, figures): number | null`, `setFiguresFetchForTests(f | null)`.

- [ ] Tests: one request per indicator for all countries; cache hit under 30 days makes no request; stale refreshes; outage uses cache, then returns the country with no figures; nulls/garbage ignored; evidence title "World Bank, World Development Indicators: <country>" with a `https://data.worldbank.org/country/<cc>` URL; affordability for USD and unknown currency (null); app role can't insert into `research.public_figures`.
- [ ] Run, fail, implement, green, commit.

### Task 3: Mock engine for both models

**Files:** Modify `products/prove/research/adapters/mock.ts`, `products/prove/tests/research/engine-contract.test.ts` (sample input per model via `SAMPLE_INPUTS: Record<ModelType, ExperimentInputs>`). Test: same file.

- [ ] Tests: each model's mock result validates; reaction block has one group per stakeholder and rounds+1 timeline points; market block ranks every input market, all reasons `ai_judgement`; buyerProfile null for reaction.
- [ ] Run, fail, implement, green, commit.

### Task 4: HTTP adapters

**Files:** Create `products/prove/research/adapters/http.ts`, `mirofish.ts`, `agentsociety.ts`, `tests/helpers/fake-engine.ts`. Modify `products/prove/research/engine.ts` (factories), contract test (`optionsFor(key)`).

**Produces:** `engineClient({ baseUrl, token, fetch? })` with `create/start/status/cancel`; `EngineNotConfigured` error (503); `mirofishEngine(o)`, `agentsocietyEngine(o)`; `EngineOptions` gains `fetch?`, `baseUrl?`, `token?`.

- [ ] Tests (contract test picks them up): full run via the fake service; `X-Tenant-Id` mismatch → `EngineNotFound`; 503 → `EngineNotConfigured`; answer citing an unknown figure id → invalid; runMetadata from engine usage; no token in any result.
- [ ] Run, fail, implement, green, commit.

### Task 5: Routing, figures in the job, Zep gate

**Files:** Modify `products/prove/research/engine.ts`, `products/prove/research/index.ts`. Test: `products/prove/tests/research/reaction-market.test.ts`.

- [ ] Tests: routes fall back to mock without env; reaction stays on mock unless `RESEARCH_REACTION_LIVE=true`; `start` loads figures for market and passes them in ctx; `EngineNotConfigured` fails the run at once with the neutral message; audit/event metadata for a reaction experiment holds no seed text; Beta can't read Acme's reaction/market experiment; sales gets refused; Scenario C (price rise → groups + timeline) and D (3 markets ranked with reasons) run end to end on the mock.
- [ ] Run, fail, implement, green, commit.

### Task 6: Docs, env, audit, full suite, PR

- [ ] `docs/research-contract.md` and `.env.example` (`RESEARCH_MIROFISH_URL`, `RESEARCH_AGENTSOCIETY_URL`, `ENGINE_SERVICE_TOKEN`, `RESEARCH_REACTION_LIVE`).
- [ ] `npm test`, `npm run typecheck`, `npm run lint` all clean; audit against the security, engineering and UX checklists; open the PR.
