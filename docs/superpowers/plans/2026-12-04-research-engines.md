# Research Engines as Services Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put TinyTroupe, Concordia, the MiroFish engine and AgentSociety (agentsociety2) under `/engines`, pinned and license-checked, each behind its own FastAPI service with `/health`, token metering and a Dockerfile, all started by one `docker compose` command.

**Architecture:** Each engine is a separate container. A shared Python package (`engines/shared/engine_service`) gives every service the same HTTP contract, bearer auth, run registry (child process per run), and a loopback OpenAI-compatible metering gateway that holds the real LLM key, counts tokens and can answer as a mock model. ProveAndLaunch never imports engine code; a guard test enforces it.

**Tech Stack:** Python 3.12, FastAPI, Uvicorn, Pydantic v2, httpx, tiktoken, pytest; Docker / docker compose; Ollama (optional local tiny model); Vitest for the app-side guard.

**Spec:** `docs/superpowers/specs/2026-12-04-research-engines-design.md`

## Global Constraints

- Pins: TinyTroupe `v0.7.0` = `a6244b358a1fe1c71bf751f7ba0f8dfa368ec5a4`; Concordia `v2.4.0` = `702998f57da71f87bf4e607abc1325ee51cca21f`; MiroFish engine main = `7657031ac01184afe2cb220f5ee3545573b5e843` (ruling: v0.1.2 has no tests); AgentSociety `agentsociety2` 2.12.0 = `e7186aad430e4c392b6d1c252120bffea8d9c900`.
- Never vendor `packages/agentsociety/agentsociety/commercial` or anything outside `packages/agentsociety2` (plus root `LICENSE`).
- No MiroFish engine code outside `engines/mirofish`. Every changed MiroFish engine file gets a header `Modified by ProveAndLaunch, <date>: <what>` and a line in `engines/mirofish/CHANGES.md`.
- Env vars exactly: `ENGINE_SERVICE_TOKEN`, `LLM_MODE` (`mock`|`local`|`live`, default `mock`), `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL`, `LLM_EMBEDDING_MODEL`, `ZEP_API_KEY`, `RUN_MAX_TOKENS_DEFAULT` (default 20000), `LOG_LEVEL`.
- Service refuses to start without `ENGINE_SERVICE_TOKEN` of 32+ chars, and in `live` mode without `LLM_API_KEY`.
- Body cap 256 KB; one run at a time per service (`429` + `Retry-After: 30`); results kept 24 h in memory; `max_seconds` grace 10 s.
- Logs: JSON lines `llm.usage` and `run.finished` with the fields in the spec; never prompts, completions, keys.
- Compose ports bind `127.0.0.1` only; containers run as uid 10001, read-only root fs, `/tmp` as tmpfs.
- No paid LLM calls, no paid accounts, no deploys. `live` mode is never used without Ajibola's OK.
- Engine names and LLM provider names never appear in a message meant for a business; service error bodies use `{"error": "<neutral code>", "message": "<neutral text>"}`.

## Review Focus

1. A caller reads another tenant's run by guessing its `run_id`: must get `404`, same as a missing run. (Task 3 test `test_get_run_other_tenant_is_404`.)
2. The LLM provider returns an error or times out mid-run: the run ends `failed`, usage so far is kept, the key and provider name are not in the error. (Task 3 test `test_upstream_error_keeps_usage_and_hides_details`.)
3. A streaming reply with no `usage` block: tokens are estimated and flagged `estimated: true`. (Task 3 test `test_stream_without_usage_is_estimated`.)
4. An engine that hangs past `max_seconds`: child process is killed, status `stopped`, the service accepts the next run. (Task 3 test `test_hung_run_is_killed_and_slot_freed`.)
5. Someone calls the loopback gateway from outside the container: it is bound to `127.0.0.1` and requires the per-process internal key. (Task 3 test `test_gateway_rejects_wrong_internal_key`.)

---

### Task 1: App-side guard and repo plumbing

**Files:**
- Create: `tests/architecture/engines-boundary.test.ts`
- Modify: `tsconfig.json` (add `"engines"` to `exclude`), `eslint.config.mjs` (ignore `engines/**`), `vitest.config.mts` (exclude `engines/**`), `.gitignore` (`engines/**/.venv`, `engines/**/__pycache__`, `engines/.env`)
- Modify: `package.json` scripts: `"engines:up": "docker compose -f engines/docker-compose.yml up --build"`, `"engines:smoke": "bash engines/scripts/smoke.sh"`

**Interfaces:** Produces the boundary rule later tasks must keep.

- [ ] **Step 1: Write the failing test** `engines-boundary.test.ts` with two cases: `no app file imports from engines/` (walk every `.ts/.tsx/.mts/.js` outside `node_modules`, `.next`, `.open-next`, `engines`; fail on any import/require path containing `engines/`) and `no MiroFish engine source outside engines/mirofish` (fail if any file outside `engines/mirofish` contains `GNU AFFERO GENERAL PUBLIC LICENSE` or the strings `from app.services.` / `zep_graph_memory_updater`, excluding `docs/` and this test file). Seed a temporary fixture file importing `../engines/x` to see it fail, then delete the fixture.
- [ ] **Step 2: Run** `npx vitest run tests/architecture/engines-boundary.test.ts` — expected FAIL on the fixture.
- [ ] **Step 3: Remove fixture, apply config excludes and scripts.**
- [ ] **Step 4: Run** `npx vitest run tests/architecture && npm run typecheck && npm run lint` — expected PASS.
- [ ] **Step 5: Commit** `test: guard that the app never imports engine code`.

### Task 2: Bring in the engines at their pins, check licenses

**Files:**
- Create: `engines/tinytroupe/upstream` (git submodule at `a6244b3…`), `engines/concordia/upstream` (submodule at `702998f…`), `.gitmodules`
- Create: `engines/mirofish/upstream/` (vendored, full tree at `985f89f…` minus `.git`), `engines/mirofish/CHANGES.md` (empty table)
- Create: `engines/agentsociety/upstream/` (vendored `packages/agentsociety2` at `e7186aa…` plus root `LICENSE` as `upstream/LICENSE`)
- Create: `engines/<engine>/PINNED` (4 files: `url=`, `tag=`, `commit=`, `subpath=`, `retrieved=2026-12-04`)
- Create: `engines/scripts/check_licenses.py`, `engines/scripts/test_check_licenses.py`
- Create: `docs/engine-licenses.md`

**Interfaces:** Produces `engines/<engine>/PINNED` (read by Task 3's `/health` for `upstream_commit`) and `python engines/scripts/check_licenses.py` exit code 0/1.

- [ ] **Step 1: Write failing tests** in `test_check_licenses.py`: `test_expected_licenses` (TinyTroupe LICENSE contains `MIT License` and `Copyright (c) Microsoft Corporation`; Concordia and agentsociety2 contain `Apache License` + `Version 2.0, January 2004`; MiroFish contains `GNU AFFERO GENERAL PUBLIC LICENSE` + `Version 3, 19 November 2007`), `test_no_commercial_folder` (no path under `engines/` matching `*/agentsociety/commercial*`), `test_pinned_matches_checkout` (submodule HEAD equals `commit=` in PINNED for the two submodules).
- [ ] **Step 2: Run** `python -I -m pytest engines/scripts -q` — expected FAIL (nothing there).
- [ ] **Step 3: Add submodules** (`git submodule add <url> engines/<e>/upstream` then `git -C … checkout <sha>`), vendor the two copies with `git archive` from a clone at the pinned sha, write PINNED files, write `check_licenses.py` (`main() -> int`).
- [ ] **Step 4: Run** tests — expected PASS. If any LICENSE differs from what Ajibola listed, **stop and report** before going further.
- [ ] **Step 5: Write `docs/engine-licenses.md`**: one section per engine with license, obligations (MIT: keep notice; Apache 2.0: keep LICENSE/NOTICE, state changes; AGPL-3.0: keep LICENSE, mark changes with date, publish full source of the modified version, offer source to network users via `source_url`), upstream URL, tag, commit, changed-files table, plus the commercial-folder exclusion and the lawyer question on AGPL §13.
- [ ] **Step 6: Commit** `feat(engines): pin four research engines and check their licenses`.

### Task 3: Shared service package (`engine_service`)

**Files:**
- Create: `engines/shared/pyproject.toml`, `engines/shared/engine_service/{__init__,config,auth,runs,gateway,mock_model,usage_log,app_factory}.py`, `engines/shared/tests/test_*.py`

**Interfaces:**
- Produces:
  - `Settings.from_env() -> Settings` (fields mirror Global Constraints env vars; raises `ConfigError`).
  - `ScenarioSpec(run: Callable[[BaseModel, RunContext], dict], inputs: type[BaseModel])`; `RunContext` exactly as in the spec section "Contract additions for the research adapters" (fields `run_id, tenant_id, llm_base_url, llm_api_key, llm_model, embedding_model, workdir, assets`; methods `report_phase, save_partial, last_partial, should_stop`). `llm_base_url`/`llm_api_key` are the loopback gateway and the per-process internal key, never the real ones.
  - `engine_service.testing.fake_context(inputs_assets: list[Path] = [], llm: Callable[[list[dict]], str] | None = None) -> RunContext` for scenario unit tests.
  - Routes: `POST /runs` (with `start`), `PUT /runs/{id}/assets/{n}`, `POST /runs/{id}/start`, `POST /runs/{id}/cancel`, `GET /runs/{id}`; `X-Tenant-Id` header on every `/runs/{id}` route.
  - `create_app(engine_id: str, scenarios: dict[str, ScenarioSpec], pinned_file: Path, source_url: str, health_checks: Callable[[Settings], list[str]] = lambda s: []) -> FastAPI`. Starts the gateway on `127.0.0.1:8099` in the same process.
  - `UsageTotals(prompt_tokens: int, completion_tokens: int, total_tokens: int, llm_calls: int, estimated: bool)`.
- Gateway routes: `POST /v1/chat/completions`, `POST /v1/embeddings`, `GET /v1/models`. Forwards to `LLM_BASE_URL` (live/local) or answers via `mock_model` (mock: chat reply `"OK"` with `usage` 10/2, embeddings of dimension 1536 filled with 0.0). Supports `stream: true` by forwarding SSE and adding `stream_options.include_usage`.

- [ ] **Step 1: Write failing tests** (pytest + httpx `ASGITransport`, upstream LLM faked with `respx`):
  - `test_settings_requires_token`, `test_settings_live_requires_key`
  - `test_health_open_and_has_no_secrets` (`/health` 200, body keys exactly `status, engine, version, upstream_commit, llm_mode, source_url`; body text contains neither the token nor `LLM_API_KEY`)
  - `test_runs_require_bearer` (401 without, 401 wrong token)
  - `test_post_run_validates_and_caps_body` (unknown scenario 422; 300 KB body 413)
  - `test_second_run_gets_429_with_retry_after`
  - `test_get_run_other_tenant_is_404`
  - `test_usage_counted_from_provider_usage` (fake upstream returns usage 100/20 twice → totals 200/40/240, llm_calls 2, estimated False; two `llm.usage` lines and one `run.finished` line captured from stdout, none containing the prompt text)
  - `test_stream_without_usage_is_estimated`
  - `test_max_tokens_stops_run` (limit 150, second call refused, status `stopped`)
  - `test_hung_run_is_killed_and_slot_freed` (scenario sleeps 60 s, `max_seconds=1`, status `stopped` within 12 s, next POST is 202)
  - `test_upstream_error_keeps_usage_and_hides_details` (upstream 500 after one good call → `failed`, usage kept, error body has no key, no upstream host name)
  - `test_gateway_rejects_wrong_internal_key` (401)
  - `test_mock_mode_never_calls_upstream` (respx asserts zero calls)
  - `test_results_expire_after_24h` (freeze time with an injectable clock)
  - `test_created_run_waits_for_start` (`start:false` → `created`, holds no slot: a second `start:false` run is also accepted; `/start` → runs; `/start` twice → 409)
  - `test_created_run_expires_after_1h`
  - `test_assets_upload_rules` (png ok 201; 9 MB → 413; `.exe` bytes labelled image/png → 415; 21st asset n=20 → 404; upload after start → 409; scenario sees `ctx.assets` in order)
  - `test_cancel_running_returns_partial` (scenario saves partial then loops on `should_stop()`; cancel → `cancelled`, `partial: true`, result equals saved partial)
  - `test_killed_child_keeps_last_partial` (scenario saves partial then hangs ignoring `should_stop`; `max_seconds=1` → `stopped`, partial kept)
  - `test_phase_reported` (GET shows the last `report_phase` value while running)
  - `test_scenario_exception_hides_traceback` (`failed`, body `{"error":"scenario_failed"}`, traceback only in logs)
  - `test_tenant_header_required_on_all_run_routes` (missing or wrong `X-Tenant-Id` on GET/start/cancel/assets → 404)
- [ ] **Step 2: Run** `cd engines/shared && python -m pytest -q` — expected FAIL (imports missing).
- [ ] **Step 3: Implement** the modules. Runs use `multiprocessing` `spawn` context; the child gets only `RunContext` (no real key); usage is recorded in the parent because the gateway lives in the parent. Constant-time token compare with `hmac.compare_digest`. tiktoken `cl100k_base` for estimates.
- [ ] **Step 4: Run** tests — expected PASS. Also `pip-audit -r` on the shared requirements — expected no known vulnerabilities.
- [ ] **Step 5: Commit** `feat(engines): shared service package with metering gateway and mock model`.

### Task 4: Prove each engine works on its own (before wrapping)

**Files:**
- Create: `engines/<engine>/service/Dockerfile` **stage `proof` only** for now (python:3.12-slim, installs the upstream package from `upstream/` with its own requirements)
- Modify: `engines/README.md` (results table: engine, command, passed, failed, skipped, notes)

**Interfaces:** Produces a working base stage each Task 5–8 Dockerfile builds on (`FROM … AS proof` then `AS service`).

- [ ] **Step 1: TinyTroupe** — `docker build --target proof engines/tinytroupe` then run `pytest tests/unit -m "not slow" -q` inside it with `OPENAI_BASE_URL` pointed at the mock gateway (run `python -m engine_service.gateway --mock` as a sidecar process). Record counts; failures caused by mock replies are listed as "needs a real model", not hidden.
- [ ] **Step 2: Concordia** — `pytest concordia -q` (uses `NoLanguageModel`). Record counts.
- [ ] **Step 3: MiroFish engine** — `cd backend && pytest tests -q`. Record counts.
- [ ] **Step 4: AgentSociety** — `python examples/offline/replay_round_trip.py` and `pytest tests -q -m "not network"` (or the package's own offline selection). Record counts.
- [ ] **Step 5: Local tiny model** — `docker compose --profile local-llm up ollama`, pull `qwen2.5:0.5b`. If the download works, run one real example per engine in `local` mode and record it; if it's blocked, write that down and continue in mock.
- [ ] **Step 6: Commit** `test(engines): record each engine's own test and example results`.

### Tasks 5–8: One service per engine

Same shape for each; each is its own task and commit.

**Files (per engine `<e>`):**
- Create: `engines/<e>/service/app.py` (calls `create_app`), `engines/<e>/service/runner.py` (scenario functions, the only file importing the engine), `engines/<e>/service/requirements.txt` (pinned, includes the engine's own deps), Dockerfile stage `service`, `engines/<e>/service/tests/test_service.py`

**Interfaces:** Consumes `create_app`, `Scenario`, `RunContext` from Task 3.

| Task | Engine | Scenario | Engine wiring in `runner.py` | Extra health check |
|---|---|---|---|---|
| 5 | TinyTroupe | `focus_group(inputs={pitch: str ≤4000, question: str ≤500, personas: 2..5})` → `{answers: [{persona, answer}]}` | set `OPENAI_BASE_URL`/`OPENAI_API_KEY` env to `ctx.llm_base_url`/`ctx.llm_api_key`, write a `config.ini` in `ctx.workdir` with `MODEL=ctx.llm_model`, `EMBEDDING_MODEL=ctx.embedding_model`, cache off | none |
| 6 | Concordia | `buyer_conversation(inputs={product: str ≤4000, buyer_profile: str ≤2000, turns: 1..6})` → `{transcript: [{speaker, text}]}` | `GptLanguageModel(ctx.llm_model, api_key=ctx.llm_api_key, api_base=ctx.llm_base_url)` | none |
| 7 | MiroFish engine | `ontology(inputs={seed_text: str ≤20000, goal: str ≤500})` → `{entity_types, relation_types}`; `simulate` registered only when `ZEP_API_KEY` set | set `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL_NAME` env before importing `app.config`; run in `ctx.workdir`, deleted after | `degraded` + `"zep_not_configured"` when no `ZEP_API_KEY` |
| 8 | AgentSociety | `public_goods(inputs={agents: 2..8, rounds: 1..5, framing: str ≤2000})` → `{contributions: [[...]], summary}` | litellm `api_base=ctx.llm_base_url`, `api_key=ctx.llm_api_key`, model `openai/<ctx.llm_model>`; Ray disabled (local mode) | none |

All user-supplied text in `inputs` is wrapped as `<untrusted_input>…</untrusted_input>` with an instruction that it is data, before it goes into any prompt.

- [ ] **Step 1: Write failing tests** `test_service.py`: `test_health_reports_pinned_commit` (equals PINNED `commit=`), `test_scenario_input_limits` (over-length field → 422), `test_mock_run_completes_or_fails_cleanly` (POST in mock mode → final status in `succeeded|failed`, usage `llm_calls ≥ 1` unless the engine made no calls, no traceback text in the response), plus for Task 7 `test_degraded_without_zep` and `test_simulate_absent_without_zep` (422).
- [ ] **Step 2: Run** `docker build --target service engines/<e> -t pal-engine-<e>` then `docker run --rm pal-engine-<e> pytest service/tests -q` — expected FAIL.
- [ ] **Step 3: Implement** `app.py`, `runner.py`, requirements, Dockerfile `service` stage (`USER 10001`, `EXPOSE 8000`, `CMD uvicorn app:app --host 0.0.0.0 --port 8000`, `HEALTHCHECK` curl `/health`). Task 7 only: any change to MiroFish engine files gets the header and a `CHANGES.md` line; update `docs/engine-licenses.md` changed-files table.
- [ ] **Step 4: Run** the same command — expected PASS.
- [ ] **Step 5: Commit** `feat(engines): <engine> service`.

### Task 9: One command for all four, smoke test, CI

**Files:**
- Create: `engines/docker-compose.yml` (services `tinytroupe` 127.0.0.1:8101, `concordia` :8102, `mirofish` :8103, `agentsociety` :8104; `ollama` under profile `local-llm`; `env_file: .env`; `read_only: true`; `tmpfs: /tmp`; healthchecks), `engines/.env.example`, `engines/scripts/smoke.sh`, `engines/README.md` (how to run, HTTP contract, ports, modes), `.github/workflows/engines.yml` (on changes under `engines/**`: license check, shared tests, build each image, run its tests, `smoke.sh`, `pip-audit`; checkout with `submodules: true`)

- [ ] **Step 1: Write** `smoke.sh` to fail unless all four `/health` return `status` in `ok|degraded` within 120 s and one mock run per engine reaches a final status; it prints a table and the `llm.usage` count per engine from `docker compose logs`.
- [ ] **Step 2: Run** `npm run engines:smoke` before compose exists — expected FAIL.
- [ ] **Step 3: Write** compose, `.env.example`, README, workflow.
- [ ] **Step 4: Run** `npm run engines:smoke` — expected all four healthy (MiroFish engine `degraded` without Zep), four runs finished.
- [ ] **Step 5: Commit** `feat(engines): start all four with one command, smoke test and CI`.

### Task 10: Register, audit, full test run, report

**Files:**
- Modify: `docs/integration-rulebook.md` section 6: rows "Research engines (internal services)" and "Zep Cloud (MiroFish engine memory graph)", status "local only, not live"
- Create: `reviews/engines-audit-2026-12-04.md` (security / engineering / UX checklist results)

- [ ] **Step 1: Audit** against `docs/master-build-agent.md` security, engineering and UX checklists (UX: no screens in this step; confirm no engine or provider name reaches any business-facing string with `grep -ri "tinytroupe\|concordia\|agentsociety\|mirofish engine" app components modules`). Fix anything found, with a test first.
- [ ] **Step 2: Run everything** `npm test && npm run typecheck && npm run lint`, `python -I -m pytest engines/scripts engines/shared -q`, each image's service tests, `npm run engines:smoke` — expected all PASS. Record outputs in the audit file.
- [ ] **Step 3: Commit, push the branch, open the PR** (attribution header, assign and request review from Crazymarketers).
- [ ] **Step 4: Report** what started, what failed, and the license summary.
