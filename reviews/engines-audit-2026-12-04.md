# Research engines as services: audit (2026-12-04)

Scope: everything this branch adds under `engines/` (four FastAPI services, the shared kit
`engines/shared/engine_service`, Dockerfiles, docker-compose, smoke test, CI), plus
`docs/engine-licenses.md`, the two register rows in `docs/integration-rulebook.md` and
`tests/architecture/engines-boundary.test.ts`. No app screens, tables or migrations changed.

Hosting: local only for now (owner's decision, 2026-12-04). Nothing is deployed. Default mode is the mock
model, so no LLM money is spent.

## Security (ASVS L2, as it applies to internal services)

| Check | Result | Notes |
|---|---|---|
| Secrets server-side only, from environment | ✓ | `LLM_API_KEY` and `ENGINE_SERVICE_TOKEN` come from env (`engines/.env`, git-ignored). Never in responses, logs or `repr`. |
| Engine code can't reach the real key | ✓ (fixed in review) | Engines only talk to a loopback metering gateway with a key that is valid for one run. Child processes scrub secrets from their env; the service pops them from its own env and marks itself non-dumpable, so `/proc/<parent>/environ` is unreadable to run code (test runs as a non-root uid). |
| Authentication | ✓ | Every `/runs` route needs the bearer service token (constant-time compare). `/health` is open and holds no secrets. |
| Tenant isolation | ✓ | Every `/runs/{id}` route requires `X-Tenant-Id` to match the run. A wrong, missing or unknown tenant gets the same 404 as a missing run. |
| Input validation and limits | ✓ | Pydantic inputs per scenario; 256 KB body cap; assets PNG/JPEG/WebP with magic bytes checked, 8 MB each, 64 MB per run; results strict JSON, 1 MB max. |
| Prompt injection | ✓ partly | Tenant text is fenced (`prompts.fence`) with a notice. Engine code can still be steered by tenant text (AgentSociety `exec`s model-written code), which is why the secret isolation and per-run keys above matter. |
| Cost limits | ✓ | Per-run token budget enforced by the gateway; timeout with grace then kill of the whole process group; one run at a time per service. |
| Container hardening | ✓ | Ports bound to 127.0.0.1, read-only root, `cap_drop: ALL`, `no-new-privileges`, uid 10001, tmpfs scratch, CA bundle as a build secret. |
| Logging | ✓ | JSON lines: `llm.usage` per call, `run.finished` per run, with tenant and run ids. No prompts or completions. Deferred minor: `run.error` keeps the child traceback. |
| Dependency vulnerabilities | Partly | pip-audit clean for three images. MiroFish engine image has 84 known vulns pinned by camel-oasis; CI reports them without failing. Fix before the `simulate` scenario or production. |
| Provider names never shown to businesses | ✓ | No app code changed. Existing engine names in `shared/db/seed.ts` and `platform/integrations/adapters/mock.ts` are super admin console data. `source_url` and `/health.engine` name the engine; app adapters must not pass them through (noted for the adapter threads). |

## Engineering (Twelve-Factor and the build rules)

| Check | Result | Notes |
|---|---|---|
| App never imports engine code | ✓ | HTTP only. `engines-boundary.test.ts` fails on imports of `engines/` or MiroFish engine markers outside `engines/`. |
| Config in env, one image per engine | ✓ | `engines/.env.example` lists every variable; mock/local/live modes. |
| Pinned, reproducible | ✓ | Commits in each `PINNED`, submodules or vendored copies, `constraints.txt` per image. |
| Licenses | ✓ | All four match: TinyTroupe MIT, Concordia Apache-2.0, MiroFish AGPL-3.0, AgentSociety Apache-2.0 (commercial folder never copied). See `docs/engine-licenses.md`. |
| Tests | ✓ | Shared kit 40/40; service tests TinyTroupe 3, Concordia 4, MiroFish engine 6, AgentSociety 4; license checker 5; app `npm test` 938/938, typecheck and lint clean. |
| Each engine's own tests run before wrapping | ✓ | Concordia 283 passed; MiroFish backend 129 passed; AgentSociety 823 passed, 20 failed (need repo files we don't copy) plus the offline example; TinyTroupe 367 passed, 116 failed (need real-model answers, the mock says "OK"). |
| Real-model run | ✗ Not done | Needs a key and the owner's OK, or a network that can reach a local model download. |

## UX

No screens in this change. The services return neutral error codes (`busy`, `not_found`, `scenario_failed`,
`upstream_error`) that the app's research screens can turn into plain messages. Results carry `phase` and
`partial`, so a screen can show progress and keep partial work when a run is stopped.

## Deferred minors (from the final review)

1. A child sending messages faster than every 50 ms can skip the deadline check.
2. `put_asset` checks status outside the lock; an upload racing start or cancel can be lost or return 500.
3. A chunked `POST /runs` body is read in full before the 256 KB cap.
4. No cap on created runs per tenant.
5. The gateway forwards any model name the engine asks for.
6. A non-JSON 200 or null usage from the provider gives a 500 and records no usage.
7. `run.error` log keeps the full child traceback.
8. `source_url` and `/health` name the engine.
9. Boundary test misses Python dotted imports and MiroFish code copied into other engine folders.
10. Shutdown doesn't wait for children.
