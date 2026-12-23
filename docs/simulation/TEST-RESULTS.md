# Test results

Run 2026-12-05 on branch `claude/project-thread-gbttq5`, cloud build container.

| Suite | Command | Result |
|---|---|---|
| App (vitest, real Postgres) | `npm test` | **1744 passed**, 10 skipped (pre-existing), 103 files |
| Typecheck / lint | `npm run typecheck`, `npx eslint` | clean |
| Engine kit + shared research protocol | `pytest engines/shared` | 53 passed |
| Engine scripts | `pytest engines/scripts` | 5 passed |
| Mesa service (in its Docker image) | `scripts/build.sh mesa test` | 7 passed |
| AgentSociety `market_entry` | `pytest engines/agentsociety/service/tests/test_market_entry.py` | 2 passed |
| MiroFish `reaction` | runs in its image in CI (`engines.yml`) | see PR checks |
| Cross-language contract | `products/prove/tests/research/engine-scenario-fixtures.test.ts` | 4 passed: engine answers validate through the app's HTTP client, `validateResult` and `checkTranscript` |
| Registry | `products/prove/tests/research/engine-registry.test.ts` | passed; `ENGINE-REGISTRY.json` matches the source |

## Acceptance (brief §11) on real models
Harness: `tests/acceptance/engines.real.test.ts` via `engines/scripts/acceptance.sh`, run 2026-12-05 on the owner's Mac
with Ollama (free, nothing pushed from the Mac). As first cloned, no engine passed. Eight bugs were found and are fixed
in the follow-up PR (see below); after those, four of five pass.

| Case | TinyTroupe | Concordia | MiroFish | AgentSociety | Mesa |
|---|---|---|---|---|---|
| Valid result (app schema), no schemaIssues | failed (crash) | passed | passed | passed | passed |
| Protocol order, no protocolIssues | — | passed | passed | passed | passed |
| Real model calls metered by the gateway | yes | yes | yes | yes | yes |

Bugs the real runs found (all fixed, each with a test):
1. MiroFish image didn't build on Apple Silicon (psutil has no arm64 wheel; no compiler in the slim image).
2. Market objections used the model's raw `cites` as evidence ids (barrier text broke the `E1` pattern).
3. Concordia's service never offered `idea_test` (only the demo scenario was registered).
4. TinyTroupe's service never offered `ad_test` (same).
5. The TinyTroupe adapter ignored the shared `url` option.
6. Concordia's live model import path didn't exist in the pinned upstream.
7. Ollama rejects `reasoning_effort` / `verbosity` that upstream Concordia sends: the gateway drops them in local mode.
8. TinyTroupe wrote its log into a read-only folder.

Also changed: the upstream timeout is configurable (`LLM_UPSTREAM_TIMEOUT`, 600 s default in local mode); the harness
default panel is at least 10 for Idea and Ad; TinyTroupe skips an unparseable memory consolidation instead of
crashing; concern labels cover how small models phrase barriers (all objections had landed in "Other concerns").
