# Research engines as separate services: design

Date: 2026-12-04. Status: draft for Ajibola's review. Nothing is built yet.

## Naming, so nobody mixes them up

- **ProveAndLaunch** (formerly "MiroFish") is our main app: Next.js on Cloudflare Workers, in this repo.
- **MiroFish engine** is the separate open-source project `666ghj/MiroFish` (AGPL-3.0). In code and docs it is always "MiroFish engine" or `engines/mirofish`, never "the app".

## Why

The build brief puts Research (idea and ad testing) and the CMO workspace after phases 1 to 3, which are done. These four agent-simulation engines are the raw material for that research work: simulated buyers, focus groups and social reactions. This step makes them runnable, licensed correctly and reachable over HTTP, so the research module can plug in later without touching their code.

## Goals

1. `/engines` holds one folder per engine: `tinytroupe`, `concordia`, `mirofish`, `agentsociety`.
2. Each engine's upstream code is pinned to a release or commit, with the hash recorded.
3. The licenses are confirmed, and `docs/engine-licenses.md` records license, obligations, pinned commit and every file we changed.
4. Each engine runs inside its own small FastAPI service with its own Dockerfile and requirements.
5. ProveAndLaunch only ever talks to the engines over HTTP. No ProveAndLaunch file imports engine code, and no MiroFish engine code is copied into the app.
6. Changes to the MiroFish engine stay inside `engines/mirofish` and are published publicly (AGPL).
7. Each service reads its LLM key from environment variables (server side only) and logs token usage per run.
8. One command starts all four (`docker compose`), and each has `/health`.
9. Each engine's own test or example has been run before it is wrapped, with results recorded.

## Non-goals (this step)

- No research screens, no CMO workspace, no credits or billing for research runs. Those come with the research module.
- No ProveAndLaunch client for the engines yet. The HTTP contract is written down so that client can be built later; the only app-side change is a guard test.
- No production hosting, no paid accounts, no paid LLM calls without Ajibola's OK.
- No changes to TinyTroupe, Concordia or AgentSociety code. If one is ever needed it is recorded in `engine-licenses.md`.

## Anti-goals (would be a failure even if it runs)

- An engine name or LLM provider name reaching a business or salesperson screen. Engine names are treated like provider names: super admin only.
- An LLM key in the repo, in a log line, in an HTTP response or inside an engine process that doesn't need it.
- One business's data appearing in another business's run, log or result.
- AGPL code from the MiroFish engine landing anywhere outside `engines/mirofish`.

## What I found (recon, 2026-12-04)

| Engine | License file | Matches what you expected | Latest release | Release commit | Notes |
|---|---|---|---|---|---|
| TinyTroupe | MIT (Microsoft) | Yes | v0.7.0 (2026-03-28) | `a6244b358a1fe1c71bf751f7ba0f8dfa368ec5a4` | 477 MB checkout (data, notebooks). OpenAI SDK, honours `OPENAI_BASE_URL`. Uses an embeddings model too |
| Concordia | Apache 2.0 | Yes | v2.4.0 (2026-03-06) | `702998f57da71f87bf4e607abc1325ee51cca21f` | 206 MB. Ships a `NoLanguageModel` for offline runs; GPT wrapper takes `api_base` |
| MiroFish engine | AGPL-3.0 | Yes | v0.1.2 (2026-03-06) | `985f89f49acbb44ee14d9d680682c741a44eeebe` | 9 MB. Already a Flask HTTP backend. **Needs Zep Cloud** (a hosted memory-graph service, key `ZEP_API_KEY`, free tier 10,000 credits a month) to build its knowledge graph, plus an OpenAI-format LLM. Python 3.11 to 3.12 only |
| AgentSociety | Apache 2.0, except `packages/agentsociety/agentsociety/commercial` | Yes | `agentsociety2` 2.12.0 has no git tag; its release commit is `e7186aad430e4c392b6d1c252120bffea8d9c900` (2026-11-24) | same | `packages/agentsociety2` is 7.7 MB, has its own Apache 2.0 LICENSE and never imports the old `agentsociety` package, so the commercial folder is not needed. The commercial folder has no license file; its README says it is under a commercial license for authorised users only. Uses litellm (OpenAI-format), mem0 and Ray |

The release tags for TinyTroupe, Concordia and the MiroFish engine are 8 to 9 months old; their main branches have moved on. I pin the release tags because they are what the projects call stable. Moving a pin later is one line in each folder's `PINNED` file plus a re-run of that engine's tests.

The ProveAndLaunch repo is **public** (checked through the GitHub API today). So anything pushed under `engines/mirofish` is public as soon as it is pushed, which already meets the AGPL publishing requirement without a separate repo.

## Approaches considered

**How the upstream code gets into `/engines`**

1. *Full copies of all four repos in our repo.* Simple, but adds about 800 MB (TinyTroupe alone is 477 MB) and would copy AgentSociety's commercial folder, which we must not redistribute.
2. *Git submodules for all four.* Light, the commit hash is recorded by git itself, but a submodule can't hold our own changes to the MiroFish engine and can't take only `packages/agentsociety2`.
3. **Mixed (my pick):** git submodules for TinyTroupe and Concordia, which we never change; a vendored copy of the MiroFish engine, because its changes must live in our folder and be published; a vendored copy of only `packages/agentsociety2` plus the root LICENSE, which keeps the commercial folder out. Every folder has a `PINNED` file with the upstream URL, tag and commit.

**How the services count tokens and keep the key safe**

1. *Patch each engine's LLM client.* Four different code paths, and it means changing upstream code.
2. **A small metering gateway inside each service (my pick).** Each FastAPI service exposes an OpenAI-compatible endpoint on `127.0.0.1` only. The engine is pointed at it (`OPENAI_BASE_URL`, `LLM_BASE_URL`, `api_base`) with a throwaway internal key. The gateway forwards to the real LLM using the real key from the environment, reads `usage` from each response and records it against the current run. Result: the real key never enters engine code, token counting works the same way for all four, and the same gateway can answer with a **mock model** for runs that cost nothing. All four engines speak the OpenAI format, so no upstream changes are needed.
3. *One shared gateway container for all four.* Fewer moving parts per engine, but couples the services, which the brief's loose-coupling rule warns against.

**Where the services run in production** (decided 2026-12-04 by Ajibola: local only for now)

1. **Local only for now (my pick).** `docker compose` on a developer machine or in CI. Costs nothing and nothing is exposed. Decide the production home when the research screens are designed and we know how long runs take.
2. *Cloudflare Containers.* Same Cloudflare account; the Workers Paid plan you already pay ($5 a month) includes 25 GiB-hours of memory and 375 vCPU-minutes a month, then pay per use. The containers are reachable only from our Worker, so no public URL. Trade-offs: disk is wiped when a container sleeps, so long simulations must save results back to ProveAndLaunch as they go, and the bigger engines need the standard instance sizes (4 to 12 GiB), which would use up the included hours quickly. Needs a short trial first.
3. *A small always-on server* (for example Hetzner, Fly.io or Railway, roughly $5 to $25 a month on a new account). Persistent disk and no sleep, but it's another account to secure, and it must be reached only through a private tunnel from the Worker.

## The design

### Folder layout

```
engines/
  README.md                 what each engine is, how to run, the HTTP contract
  docker-compose.yml        all four services, plus an optional local tiny model
  .env.example              every variable, no values
  shared/                   our own Python package, copied into each image
    engine_service/         auth, run registry, metering gateway, mock model, JSON logs
    tests/
  scripts/
    check_licenses.py       fails if a LICENSE changes or the commercial folder appears
    smoke.sh                start all four, hit /health, do one mock run each
  tinytroupe/   PINNED  upstream/ (submodule)          service/
  concordia/    PINNED  upstream/ (submodule)          service/
  mirofish/     PINNED  upstream/ (vendored, AGPL)     service/   CHANGES.md
  agentsociety/ PINNED  upstream/ (agentsociety2 only) service/
```

Each `service/` has `app.py`, `runner.py` (the only file that imports the engine), `Dockerfile`, `requirements.txt` (pinned versions) and `tests/`.

The MiroFish engine's wrapper lives inside `engines/mirofish/service/` and is treated as part of the AGPL-covered folder: it's published with it.

### HTTP contract (same for all four)

- `GET /health` (no auth): `{ "status": "ok" | "degraded", "engine": "<id>", "version": "<service version>", "upstream_commit": "<sha>", "llm_mode": "mock" | "live" | "local", "source_url": "<public source link>" }`. Never includes keys, provider names or tenant data. `degraded` when a required setting is missing (for example no Zep key for the MiroFish engine's graph step).
- `POST /runs` (bearer token `ENGINE_SERVICE_TOKEN`): body `{ "tenant_id": uuid, "scenario": string, "inputs": object, "limits": { "max_tokens": int, "max_seconds": int } }`. Returns `202 { "run_id": uuid }`. Body capped at 256 KB; unknown scenario is `422`; one run at a time per service, so a second gets `429` with `Retry-After`.
- `GET /runs/{run_id}` (bearer token, and the caller must send the same `tenant_id` as a header, or it gets `404`): `{ "run_id", "status", "phase", "partial", "result", "error", "usage": { "prompt_tokens", "completion_tokens", "total_tokens", "llm_calls", "estimated": bool } }`.
- Each run executes in a child process. It stops when it passes `limits.max_tokens` (the gateway refuses further LLM calls) or `limits.max_seconds` (the child process is ended after a 10-second grace), and the run ends as `stopped` with whatever result it had.
- Results stay in memory for 24 hours and are then dropped. Nothing tenant-related is written to disk except the MiroFish engine's per-run temp folder, which is deleted when the run ends.

### Contract additions for the research adapters (2026-12-04)

Asked for by the Ad test (TinyTroupe) and Idea test (Concordia) threads, and the same for every engine:

- All `/runs/{id}...` routes need the bearer token **and** an `X-Tenant-Id` header equal to the run's `tenant_id`; otherwise `404`.
- `POST /runs` takes `start: bool` (default `true`). With `start: false` the run is `created`: it holds no run slot, accepts assets, and is dropped after 1 hour if never started. Inputs are still validated at this point (`422`).
- `PUT /runs/{id}/assets/{n}` (`n` 0 to 19), only while `created`: raw body, `Content-Type` `image/png`, `image/jpeg` or `image/webp`, checked against the file's magic bytes, 8 MB each, 64 MB per run. `201`; `409` if the run isn't `created`; `413` / `415` otherwise. Assets live in the run's temp folder and are deleted with it.
- `POST /runs/{id}/start` → `202`; `409` unless `created`; `429` + `Retry-After` when the slot is busy.
- `POST /runs/{id}/cancel` → `202`. `created`/`queued` → `cancelled` at once. `running` → the scenario's `should_stop()` turns true; after a 10-second grace the child process is ended. Final status `cancelled`. Cancelling a finished run is a no-op `200`.
- Statuses: `created`, `queued`, `running`, `succeeded`, `failed`, `stopped`, `cancelled`.
- `GET /runs/{id}` adds `phase` (string or null, whatever the scenario last reported) and `partial` (bool). When a run ends `stopped`, `cancelled` or `failed` after the scenario saved a partial result, `result` is that last partial result and `partial` is `true`; otherwise `partial` is `false`.

**Scenario entry point** (the only thing an adapter thread writes in Python):

```python
from engine_service import ScenarioSpec, RunContext
from pydantic import BaseModel

class IdeaTestInputs(BaseModel):          # validated at POST /runs, 422 on failure
    ...

def idea_test(inputs: IdeaTestInputs, ctx: RunContext) -> dict:   # return = final result
    ctx.report_phase("individual_evaluation")   # free-form string, shown as `phase`
    ...
    ctx.save_partial({...})                     # after each stage; JSON, <= 1 MB; last one wins
    if ctx.should_stop(): return ctx.last_partial()
    ...
    return {...}                                # JSON-serialisable, <= 1 MB

SCENARIOS = {"idea_test": ScenarioSpec(run=idea_test, inputs=IdeaTestInputs)}
```

`RunContext` fields: `run_id`, `tenant_id`, `llm_base_url`, `llm_api_key` (loopback gateway and an internal key, never the real one), `llm_model`, `embedding_model`, `workdir: Path`, `assets: list[Asset]` (`n`, `path`, `content_type`). Methods: `report_phase(name: str) -> None`, `save_partial(result: dict) -> None`, `last_partial() -> dict | None`, `should_stop() -> bool` (true after cancel, or when the token or time budget is spent). The scenario runs in a child process; `report_phase` and `save_partial` send to the parent over a pipe, so the parent still has the latest partial if the child is killed. A scenario that raises ends `failed` (with the partial, if any); the error text is logged, and the response says only `{"error": "scenario_failed"}`.

Scenarios are plain functions, testable without the service: `engine_service.testing.fake_context(inputs_assets=..., llm=...)` gives a `RunContext` backed by a scripted fake model.

First scenarios, one per engine, chosen to be small and to match the research use:

| Engine | Scenario id | What it does |
|---|---|---|
| TinyTroupe | `focus_group` | 2 to 5 personas react to a product pitch and answer one question |
| Concordia | `buyer_conversation` | a short game-master scene between a seller and a simulated buyer |
| AgentSociety | `public_goods` | the package's public-goods game example with a few agents |
| MiroFish engine | `ontology` | seed text in, entity and relation ontology out (LLM only). `simulate` (full social simulation) is only enabled when `ZEP_API_KEY` is set |

### Config (Twelve-Factor, server side only)

`ENGINE_SERVICE_TOKEN` (required, 32+ chars), `LLM_MODE` (`mock` default, `local`, `live`), `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL`, `LLM_EMBEDDING_MODEL`, `ZEP_API_KEY` (MiroFish engine only), `RUN_MAX_TOKENS_DEFAULT`, `LOG_LEVEL`. The service refuses to start in `live` mode without a key and never in any mode without the service token. Keys are read once at start-up and held only by the gateway.

### Token usage log

One JSON line per LLM call and one per finished run, on stdout:
`{"event":"llm.usage","engine","run_id","tenant_id","model","prompt_tokens","completion_tokens","total_tokens","estimated","ts"}` and `{"event":"run.finished", ..., totals, "status", "duration_ms"}`.
No prompts, no completions, no keys. If a provider leaves `usage` out (some streaming replies), tokens are counted with tiktoken and marked `"estimated": true`. The same totals come back in `GET /runs/{id}` so ProveAndLaunch can charge research credits later.

### LLM modes

- `mock`: the gateway answers chat and embedding calls itself with short fixed replies. Costs nothing; used for `/health`, CI and the smoke test. Engines that need strictly shaped JSON will fail their scenario in mock mode, and that is expected; the service and wiring are what's tested.
- `local`: points at an optional Ollama container in the compose file (`--profile local-llm`) with a tiny free model (Qwen2.5 0.5B, about 400 MB). Real end-to-end runs at no cost, slow and low quality. I'll try this for the proof runs; if the model download is blocked I fall back to mock and say so.
- `live`: a real provider key. Only with your OK.

### Security (ASVS L2 items that apply)

- Bearer token compared in constant time; `/health` is the only open route.
- In compose, ports are bound to `127.0.0.1` only; containers run as a non-root user with a read-only root filesystem except a temp volume.
- Input validated with Pydantic, size-capped; `tenant_id` required and echoed into every log line and run record; a run is only readable with its own `tenant_id`.
- Lead and company text sent into an engine is untrusted: it is passed as data, never as instructions to the service, and the scenario prompts wrap it in a clearly marked block (the prompt-injection guard already used by the AI assistant).
- No engine or provider name in any error meant for a business; errors from the service use neutral wording and the details go to the log.
- Dependencies pinned; `pip-audit` runs in CI.

### ProveAndLaunch side

- `tsconfig.json`, ESLint and Vitest ignore `engines/`.
- New guard test `tests/architecture/engines-boundary.test.ts`: fails if any file outside `engines/` imports from `engines/`, or if any file outside `engines/mirofish` contains MiroFish engine source (checked by the engine's Python package path names and its AGPL header).
- No client, no screens, no database changes in this step.

### Licenses and publishing

`docs/engine-licenses.md` records, per engine: license, what we must do, upstream URL, tag, commit, and a table of changed files (expected empty except the MiroFish engine). AGPL steps for the MiroFish engine: keep its LICENSE; mark each file we change with a notice and date; list changes in `engines/mirofish/CHANGES.md`; publish the folder (the repo is public); `/health` and every response from the MiroFish engine service carry `source_url` pointing at that folder, which covers the network-use clause. The brief's rule that engine names never reach businesses means this link stays in the service and the super admin console, not on business screens; whether that satisfies AGPL section 13 for businesses who use research results indirectly is a question for a lawyer before research goes live.

The integration register gets two rows: "Research engines (internal services)" and "Zep Cloud (MiroFish engine memory graph)", both "local only, not live". Zep would receive any seed text we send it, so it needs the same terms and privacy review as other providers before real business data goes near it.

### Proof each engine works (before wrapping)

Run inside each engine's own Docker build stage, so the Python versions match:
- TinyTroupe: its unit tests that need no API (`pytest tests/unit -m "not slow"` with LLM calls going to mock or local), then one example notebook's script form against the local tiny model.
- Concordia: its own test suite (`pytest concordia`, which uses `NoLanguageModel`), then one example with `NoLanguageModel`.
- MiroFish engine: `pytest backend/tests` (its Zep and LLM calls are mocked in those tests).
- AgentSociety: `examples/offline/replay_round_trip.py` and the package tests that need no API.
Results, with pass and fail counts, go in `engines/README.md`.

## Left to the builder

Exact scenario prompts, the internal module layout of `engine_service`, and the base images (slim Python matching each engine's range: 3.12 for all four).

## Your calls in this document (please check)

1. Pin release tags, not latest main.
2. Submodules for TinyTroupe and Concordia, vendored copies for the MiroFish engine and agentsociety2.
3. The metering gateway approach, with mock as the default mode.
4. One run at a time per service, results kept 24 hours in memory.
5. No ProveAndLaunch client yet, only the guard test.
6. AGPL publishing through the existing public repo rather than a separate public repo.
