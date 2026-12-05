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
| Cross-language contract | `tests/research/engine-scenario-fixtures.test.ts` | 4 passed: engine answers validate through the app's HTTP client, `validateResult` and `checkTranscript` |
| Registry | `tests/research/engine-registry.test.ts` | passed; `ENGINE-REGISTRY.json` matches the source |

## Acceptance (brief §11) on real models
Harness: `tests/acceptance/engines.real.test.ts` via `engines/scripts/acceptance.sh`. **Pending** the owner's Mac run.

| Case | TinyTroupe | Concordia | MiroFish | AgentSociety | Mesa |
|---|---|---|---|---|---|
| Valid result + protocol order | pending | pending | pending | pending | pending |
| No URLs/emails/phones in output | pending | pending | pending | pending | pending |
| Budget stop (429) honoured | pending | pending | pending | pending | pending |
| Tenant header required | pending | pending | pending | pending | pending |
