# Simulation engine integration: implementation tracker

Source of truth for each engine's facts: [`ENGINE-REGISTRY.json`](../../ENGINE-REGISTRY.json) (generated from
`products/prove/research/engine-registry.ts`). This file tracks the work. Brief: "Prove & Launch Master Simulation
Integration Brief" v1.0 (owner's mandate, 2026-12-05). Branch `claude/project-thread-gbttq5`.

Status ladder (brief §12): discovered → licence verified → acquired → adapter built → smoke tested → end-to-end
tested → benchmarked, or blocked. A clone is not an integration; a mock response is not a test.

## Engines

| Engine | Product | Role | Licence | Status | Next step / blocker |
|---|---|---|---|---|---|
| TinyTroupe | Ad (Idea support) | default Ad | MIT | adapter built | Real run crashed in an upstream memory step (guard added); rerun with a stronger vision model. Video/audio not ingested yet (text + images) |
| Concordia | Idea (Reaction support) | default Idea | Apache-2.0 | **e2e tested** (qwen2.5:7b, 781 s) | Benchmark vs SOTOPIA |
| MiroFish engine | Reaction | default Reaction | AGPL-3.0 (separate service) | **e2e tested** (qwen2.5:7b, 484 s) | Upstream `simulate` (OASIS) waits on re-pinning camel-oasis's vulnerable deps |
| AgentSociety 2 | Market | default Market | Apache-2.0 | **e2e tested** (qwen2.5:7b, 623 s) | v1 evaluated: not used (v2 is the maintained line, v1's repo has a commercial folder) |
| Mesa | Market | secondary | Apache-2.0 | **e2e tested** (qwen2.5:7b, 384 s, 40 % of AgentSociety's tokens) | Benchmark vs AgentSociety on quality |
| SocioVerse | all four (grounding) | secondary | Apache-2.0 code; user pool not usable | licence verified | Use its grounding method with our own evidence personas, never its X/Rednote user pool |
| SOTOPIA | Idea (negotiation) | secondary | MIT | licence verified | Service + sales-pitch/negotiation scenario |
| AgentTorch | Market | secondary | AGPL-3.0+ (separate service, owner OK 2026-12-05) | licence verified | Service as Market population engine (same hook as Mesa) |
| OASIS | Reaction | secondary | Apache-2.0 | licence verified | Service on a current release; not independent of MiroFish |
| Generative Agents | Ad, Idea | secondary | Apache-2.0 | licence verified | Port memory + reflection into a journeys service; unmaintained since 2023 |
| GenSim | all four | — | MIT but "academic purposes only" | **blocked** | Needs authors' written permission. Alternatives: YuLan-OneSim, OASIS |
| YuLan-OneSim | Idea, Reaction | secondary | Apache-2.0 | licence verified | Service + social-experiment scenario |
| Y Social | Reaction | secondary | GPL-3.0 (separate service, owner OK 2026-12-05) | licence verified | Service as Reaction network engine |
| SimCore | Idea, Reaction | — | unknown | discovered (unidentified) | No such project found; owner asked for a link |
| GAMA | Market (geo) | secondary | GPL-3.0 (separate service, owner OK 2026-12-05) | licence verified | Headless Java service for geographic accessibility |
| AgentScope | orchestration | orchestration | Apache-2.0 | licence verified | Only if our job queue can't run sequential multi-engine workflows (it can) |

## Phases (brief §9)

| Phase | State | Evidence |
|---|---|---|
| 0 Audit | done | Licences and commits checked 2026-12-05 by cloning each upstream; existing engines, adapters, tests reviewed |
| 1 Foundation | done before this brief (PRs 31, 38, 42, 47) + registry here | Research module, shared layer, engine services kit, job queue, tenant isolation, metering gateway; `engine-registry.ts` |
| 2 Core four | 3 of 4 passed real-model runs (Ad pending a vision model) | Reaction (MiroFish) and Market (AgentSociety) engine scenarios added; all four pass app schema + protocol checks with a scripted model |
| 3 Alternatives | 1 of 12 integrated (Mesa); 1 blocked, 1 unidentified; 9 licence-verified with a plan | This tracker |
| 4 Product wiring | Market can switch to Mesa (`RESEARCH_ENGINE_MARKET=mesa`); screens unchanged | `engine.ts preferredEngine` |
| 5 Benchmarks and release | acceptance harness ready; first runs on owner's Mac | `tests/acceptance`, `engines/scripts/acceptance.sh` |

## Log

- 2026-12-05: licences verified for all candidates; owner decisions: copyleft engines as separate services; real-model tests on owner's Mac with Ollama.
- 2026-12-05: shared research protocol (`engine_service.research`), Reaction on MiroFish, Market on AgentSociety, Mesa service, registry, acceptance harness.
- 2026-12-05: PR 53 merged (0050 live). Real-model acceptance on the owner's Mac (qwen2.5:7b): Concordia, MiroFish, AgentSociety, Mesa passed after 8 fixes; TinyTroupe crashed in upstream memory consolidation on a 3B vision model. Fixes, guard and results in the follow-up PR.
