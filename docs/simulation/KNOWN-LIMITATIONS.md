# Known limitations

Honest list of what the simulation layer does not do yet. Each item names where it is tracked.

## Results
- **Simulated people are not real people.** Every result is a model's judgement of how described buyers might react.
  The disclaimer flow (migration 0034) and the evidence labels (`EVIDENCE-QUALITY.md`) say so on every screen.
- **Real-model runs so far are on a small local model.** Idea, Reaction and both Market engines passed on qwen2.5:7b
  (owner's Mac, 2026-12-05). The Ad test has not passed yet: it needs a vision model with a large enough context.
- **Small local models are weaker.** Runs on a 7B Ollama model are a functional test, not a quality benchmark.
  Production quality needs the model chosen in Console → Research AI model.
- **Calibration is empty.** Prediction-vs-reality calibration (Learning area) needs real outcomes from businesses.

## Engines
- **Reaction does not yet use MiroFish's OASIS `simulate` step.** Upstream pins vulnerable dependencies through
  camel-oasis; the `reaction` scenario uses MiroFish's graph stage plus our shared spread protocol instead.
  `RESEARCH_REACTION_LIVE` is still off: the local run passed, turning it on for businesses is the owner's call.
- **AgentSociety's environment router is not used**: it executes model-written code. Market uses an in-process
  `MarketWorld` that only answers `market_state` and `submit_decision`.
- **Mesa adoption is a Bass-style model**, not a full economy. Its parameters come from evidence figures where they
  exist (World Bank internet use, income), otherwise from stated defaults listed in the result's assumptions.
- **Concern labels are keyword-based.** Widened after the real runs (every objection had landed in "Other concerns");
  still to check on the next real run.
- **TinyTroupe reads text and images only**: video and audio ads are not ingested.
- **Market figures**: World Bank only (cached 30 days); `api.worldbank.org` is blocked in the cloud build env so tests
  use fakes.

## Engines not integrated yet (see `IMPLEMENTATION-TRACKER.md`)
- 9 licence-verified engines have a plan but no service yet: SOTOPIA, AgentTorch, OASIS, Generative Agents,
  YuLan-OneSim, Y Social, GAMA, SocioVerse (method only), AgentScope (only if needed).
- **GenSim is blocked** ("academic purposes only"). **SimCore** could not be identified.
- **SocioVerse's user pool is never used**: it is built from real X/Rednote users with inferred demographics.

## Operations
- Hosting is local only (`npm run engines:up`, 127.0.0.1). No production engine hosting is set up; deploying needs
  the owner's approval (`DEPLOYMENT.md`).
- Engine processes share one service uid; secrets are popped at start and dumps are disabled. A per-run sandbox is
  future work.
- AGPL §13 view from a lawyer on indirect network use is still owed (MiroFish, AgentTorch).
