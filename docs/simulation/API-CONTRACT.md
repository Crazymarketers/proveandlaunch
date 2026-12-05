# Engine API contract

Every engine service speaks the same HTTP contract (full table in [`engines/README.md`](../../engines/README.md#http-contract-same-for-all-four)).
The brief's adapter interface maps onto it like this:

| Brief (§7) | Contract | Notes |
|---|---|---|
| `capabilities()` | registry entry (`runs`, `scenarios`, `modalities`, `resources`) + `GET /health` | Static facts in ENGINE-REGISTRY.json; live state from /health |
| `health()` | `GET /health` → `{status, engine, version, upstream_commit, llm_mode, issues}` | No auth; console checks with a 3 s timeout |
| `estimate()` | app side: `registerModelProfile(...).estimate` | The accepted estimate becomes `limits.max_tokens` |
| `prepare()` | app side: shared research layer (evidence, personas, owner approval) | Engines get the frozen approved panel |
| `run()` | `POST /runs` (`start:false`) → `PUT /runs/{id}/assets/{n}` → `POST /runs/{id}/start` | Created unstarted so a retried job never starts twice |
| `cancel()` | `POST /runs/{id}/cancel` | Safe to repeat |
| `checkpoint()` / `resume()` | `save_partial()` after each stage; a run cut short returns its last partial (`partial:true`) | Full resume after a service restart is not supported (runs are in memory): see KNOWN-LIMITATIONS |
| `results()` | `GET /runs/{id}` → `{status, phase, partial, result, usage}` | Results kept 24 h |

## Run plan (request)

`inputs` for generic scenarios (`reaction`, `market_entry`): `{brief, audience, inputs, focus_group: {groups, personas},
evidence, grounding, protocol: {stages, rounds, interviews, questions}, market?}`; nested fields are camelCase from the
app's TypeScript types (`engine_service/research/plan.py`). Random seed: fixed per scenario and per participant, so
reruns with the same model are as repeatable as the model allows; Mesa's dynamics are exactly reproducible.
Model settings: `llm` per run in `LLM_MODE=app` (console's Research AI model), otherwise the service's own mode.
Budget: `limits.max_tokens`, `limits.max_seconds`. Consent: per-person simulation consent is enforced by the app
before a run is created (disclaimer, migration 0034).

## Answer (`result`)

`{research, transcript, meta, diagnostics?}`. `research` is a ResearchResult without runMetadata; `transcript` the
protocol stages; `meta` `{model_type, engine_commit, llm_model, persona_count, rounds, duration_ms}`; `diagnostics`
(optional, super admin only, not stored on the business's result) holds the Reaction graph, event log and network
size, or Market assumptions and sensitivity.

Errors: neutral codes only (`scenario_failed`, `budget_exhausted`, `llm_not_configured`); details go to the service log.
