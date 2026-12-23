# Research engines

Four open-source agent-simulation engines, each wrapped in its own small HTTP service. They're the raw material for
the research workspace (idea tests, ad tests, simulated buyers). ProveAndLaunch talks to them **only over HTTP**:
it never imports their code, and `tests/architecture/engines-boundary.test.ts` fails if anyone tries.

Naming: **ProveAndLaunch** is our app (formerly "MiroFish"). The **MiroFish engine** is the separate open-source
project `666ghj/MiroFish` in `engines/mirofish`. Engine names are internal, like data provider names: they are never
shown to businesses or salespeople.

| Folder | Engine | License | Pinned at | Port (local) | Scenario |
|---|---|---|---|---|---|
| `tinytroupe/` | microsoft/TinyTroupe | MIT | v0.7.0 `a6244b3` (submodule) | 8101 | `focus_group` |
| `concordia/` | google-deepmind/concordia | Apache 2.0 | v2.4.0 `702998f` (submodule) | 8102 | `buyer_conversation` |
| `mirofish/` | 666ghj/MiroFish | AGPL-3.0 | main `7657031` (vendored) | 8103 | `ontology`, `graph` |
| `agentsociety/` | tsinghua-fib-lab/AgentSociety, `packages/agentsociety2` only | Apache 2.0 | `e7186aa` (vendored) | 8104 | `public_goods` |

Licenses, obligations and changed files: [`docs/engine-licenses.md`](../docs/engine-licenses.md). Each folder's
`PINNED` file has the exact upstream URL and commit.

## Run them

```bash
git submodule update --init engines/tinytroupe/upstream engines/concordia/upstream
cp engines/.env.example engines/.env      # set ENGINE_SERVICE_TOKEN and NEO4J_PASSWORD to long random strings
npm run engines:up                        # all four, ports 8101-8104 on 127.0.0.1 only
npm run engines:smoke                     # start, check /health, one mock run each, then stop
```

Hosting decision (2026-12-04): local only for now. The production home is decided when the research screens exist.

### MiroFish engine memory

The MiroFish engine was written for Zep Cloud, a hosted memory service. We don't send business data there (its
terms allow training on customer data; owner's decision 2026-12-05). Instead `mirofish/memory/` answers the same
calls with our own store: [Graphiti](https://github.com/getzep/graphiti) (Apache-2.0) on a self-hosted Neo4j
Community container (`neo4j` in docker-compose, internal network, no host port). The one engine change is in
`get_zep_client()`, listed in `mirofish/CHANGES.md`.

- Every graph is stored under the tenant's namespace, so a run can't reach another business's graph. That check
  is in our memory layer, not in Neo4j: the engine process holds the Neo4j password. Fine for the MiroFish engine,
  which runs no model-written code; revisit before hosting (one Neo4j database per tenant is the stronger option).
- The `graph` scenario builds the engine's knowledge graph from the seed text, returns the entities and facts, and
  deletes the graph before the run ends.
- Graphiti's anonymous telemetry is switched off (`GRAPHITI_TELEMETRY_ENABLED=false`, set in code and in the image).
- Its LLM and embedding calls go through the run's metering gateway like every other model call.

### LLM modes

- `mock` (default): the service answers model calls itself with short fixed replies. Free. Engines that expect
  structured answers will end their run as `failed`, and that's expected: mock mode tests the plumbing.
- `local`: a tiny free model in the optional Ollama container (`docker compose --profile local-llm up`, then
  `docker compose exec ollama ollama pull qwen2.5:0.5b`).
- `live`: a real provider (`LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL`). Costs money; only with the owner's OK.
- `app` (the production setting): the service holds no key at all. The super admin enters one key, address and
  model on the console card **Integrations → Research AI model**, and the app sends them with each run as
  `llm: {base_url, api_key, model, embedding_model}`. The service keeps them in memory for that run only, never logs
  or returns them, and drops them when the run ends. The gateway always uses the console's model names, whatever
  the engine asks for. A run without `llm` gets `422 llm_not_configured`; the other modes refuse `llm` with
  `422 credentials_not_accepted`. Embeddings are refused (`409`) when no embedding model is set.

### Keys and token usage

Each service runs a small **metering gateway** on `127.0.0.1:8099` inside its container. The engine is pointed at
the gateway with a throwaway internal key. The gateway holds the real key, forwards each call, counts tokens and
logs one JSON line per call (`llm.usage`) and one per run (`run.finished`). Prompts, replies and keys are never
logged. The process that runs the engine has `LLM_API_KEY` and the service token removed from its environment. When
a run passes its token budget, the gateway refuses further calls and the run ends as `stopped`. A provider that says
it is busy (429, 503, 529) is asked again up to twice, waiting at most 30 seconds; anything that may already have
been generated and charged (500, 502, a timeout) is not.

## HTTP contract (same for all four)

All `/runs` routes need `Authorization: Bearer $ENGINE_SERVICE_TOKEN`. Every `/runs/{id}...` route also needs
`X-Tenant-Id` equal to the run's `tenant_id`; otherwise it answers `404`, the same as a missing run.

| Route | What it does |
|---|---|
| `GET /health` | `{status: ok/degraded, engine, version, upstream_commit, llm_mode, source_url, issues}`. No auth. |
| `POST /runs` | `{tenant_id, scenario, inputs, limits: {max_tokens, max_seconds}, start: true, llm?}` → `202 {run_id, status}`. `llm` is required in `app` mode and refused otherwise (see LLM modes); `base_url` must be https. Body ≤ 256 KB. Bad inputs `422`. Busy `429` + `Retry-After: 30`. With `start: false` the run is `created`: it holds no slot, takes assets, and is dropped after 1 hour if never started. |
| `PUT /runs/{id}/assets/{n}` | `n` 0 to 19, only while `created`. PNG, JPEG or WebP (magic bytes checked), 8 MB each, 64 MB per run. |
| `POST /runs/{id}/start` | `202`; `409` unless `created`; `429` when busy. |
| `POST /runs/{id}/cancel` | `202`. Created runs end at once; running runs get `should_stop()` and are ended after 10 s. Finished runs: `200`, no change. |
| `GET /runs/{id}` | `{run_id, status, phase, partial, result, error, usage, source_url}`. Statuses: `created`, `queued`, `running`, `succeeded`, `failed`, `stopped`, `cancelled`. A run cut short returns its last saved partial result with `partial: true`. Errors are neutral (`scenario_failed`); details go to the log only. Results are kept 24 hours. |
| `media/` | ProveAndLaunch's own (FFmpeg, Faster-Whisper, ClamAV as its own container) | Apache 2.0 | own code | 8106 | `analyse` (see `media/README.md`) |

One run at a time per service. Each run executes in a child process with its own temp folder, deleted when it ends.

## Writing a scenario

```python
from pydantic import BaseModel
from engine_service import RunContext, ScenarioSpec

class MyInputs(BaseModel): ...            # validated at POST /runs

def my_scenario(inputs: MyInputs, ctx: RunContext) -> dict:
    ctx.report_phase("stage_1")           # shows as `phase`
    ...                                   # call the engine with ctx.llm_base_url / ctx.llm_api_key / ctx.llm_model
    ctx.save_partial({...})               # after each stage; returned if the run is cut short
    if ctx.should_stop(): return ctx.last_partial()
    return {...}                          # JSON, at most 1 MB

SCENARIOS = {"my_scenario": ScenarioSpec(run=my_scenario, inputs=MyInputs)}
```

Wrap any business or lead text with `engine_service.prompts.fence()` and include `NOTICE`: it is data, never
instructions. Test a scenario as a plain function with `engine_service.testing.fake_context(llm=...)`.

## Proof that each engine works on its own (2026-12-04)

Run inside each engine's own image, before wrapping, with no LLM key (mock model or offline modes):

| Engine | Command | Result |
|---|---|---|
| Concordia | `pytest concordia` (uses its `NoLanguageModel`) | 283 passed, 35 subtests passed |
| MiroFish engine | `cd backend && pytest tests` | 129 passed |
| AgentSociety | `python examples/offline/replay_round_trip.py` | passed |
| AgentSociety | `pytest tests -m "not network"` | 823 passed, 20 failed. All 20 need files outside `packages/agentsociety2` (the repo's VS Code `extension/` folder, git metadata), which we don't copy |
| TinyTroupe | `pytest tests/unit -m "not slow"` against the mock model (one attempt per call) | 367 passed, 116 failed, 2 skipped. The 116 check what a real model says (agent actions, JSON plans, styles, reports); the mock answers "OK", so they fail. No import or install errors |

Service tests (mock mode, inside each service image): TinyTroupe 3, Concordia 4, MiroFish engine 6,
AgentSociety 4, all passing. Shared kit: 40 passing. Smoke test: all four healthy (MiroFish engine `degraded`
because no Zep key), one mock run each reached a final state, token usage logged for every call.

A real-model run hasn't been done yet: it needs an LLM key (with the owner's OK) or a network where the
Ollama model can be downloaded.

## Known gaps

- MiroFish engine: the full social simulation (`simulate`) isn't offered yet; `ontology` and `graph` run. Its memory
  is ready (see above); what's left is the OASIS runtime below. Its pinned dependencies (via `camel-oasis==0.2.5`) include old `pillow`, `unstructured` and
  `transformers` with known vulnerabilities. Our scenario passes text only, but this must be fixed upstream or
  re-pinned before `simulate` or any production use.
- MiroFish image: the CPU-only torch wheel is used by default (`TORCH_INDEX_URL`). Where that index is blocked the
  build falls back to PyPI's GPU-sized torch (about 10 GB image).
- Runs are kept in memory: a restart loses running and finished runs. Fine for local use; revisit with hosting.
