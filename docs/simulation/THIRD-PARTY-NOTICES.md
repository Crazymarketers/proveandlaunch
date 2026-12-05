# Third-party notices

Licences verified 2026-12-05 by cloning each upstream at the pinned commit. Exact pins: `ENGINE-REGISTRY.json`.
Each engine service image also carries the upstream `LICENSE` (and `NOTICE` where one exists).

## Included in this repository
| Engine | Upstream | Licence | How included | Our wrapper licence |
|---|---|---|---|---|
| TinyTroupe | microsoft/TinyTroupe v0.7.0 | MIT | git submodule | Apache-2.0 |
| Concordia | google-deepmind/concordia v2.4.0 | Apache-2.0 | git submodule | Apache-2.0 |
| MiroFish engine | 666ghj/MiroFish | AGPL-3.0 | vendored, changes in `CHANGES.md` | AGPL-3.0 (separate HTTP service) |
| AgentSociety 2 | tsinghua-fib-lab/agentsociety `packages/agentsociety2` | Apache-2.0 (commercial folder never copied) | vendored | Apache-2.0 |
| Mesa | projectmesa/mesa 3.5.4 | Apache-2.0 | PyPI wheel, LICENSE + NOTICE copied into image | Apache-2.0 |

Other runtime dependencies (graphiti-core, neo4j driver, FastAPI, Pydantic and so on) keep their own licences, shipped
inside each image's site-packages.

## Verified, not included yet
| Engine | Licence | Condition |
|---|---|---|
| SOTOPIA | MIT | — |
| OASIS | Apache-2.0 | — |
| Generative Agents | Apache-2.0 | — |
| YuLan-OneSim | Apache-2.0 | — |
| AgentScope | Apache-2.0 | — |
| SocioVerse | Apache-2.0 (code) | Its user pool of real social-media users is never used |
| AgentTorch | AGPL-3.0-or-later | Separate HTTP service only (owner decision 2026-12-05) |
| Y Social | GPL-3.0 | Separate HTTP service only (owner decision 2026-12-05) |
| GAMA | GPL-3.0 | Separate HTTP service only (owner decision 2026-12-05) |
| GenSim | MIT + "academic purposes only" | **Blocked**: not used without the authors' written permission |

The ProveAndLaunch application is all rights reserved and talks to copyleft engines only over HTTP.
