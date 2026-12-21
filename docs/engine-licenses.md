# Research engine licenses

Checked 2026-12-04 against each repository's own LICENSE file. `engines/scripts/check_licenses.py` re-checks the
license text on every CI run and fails if it changes or if AgentSociety's commercial folder ever appears.

Not legal advice. Have a lawyer confirm the AGPL section before research results reach businesses.

Engine names are internal. Like data provider names, they are shown only in the super admin console, never to
businesses or salespeople.

## Summary

| Engine | License | Upstream | Pinned at | How it's included | Files we changed |
|---|---|---|---|---|---|
| TinyTroupe | MIT | https://github.com/microsoft/TinyTroupe | tag `v0.7.0`, commit `a6244b358a1fe1c71bf751f7ba0f8dfa368ec5a4` | git submodule `engines/tinytroupe/upstream` | none |
| Concordia | Apache 2.0 | https://github.com/google-deepmind/concordia | tag `v2.4.0`, commit `702998f57da71f87bf4e607abc1325ee51cca21f` | git submodule `engines/concordia/upstream` | none |
| MiroFish engine | AGPL-3.0 | https://github.com/666ghj/MiroFish | commit `7657031ac01184afe2cb220f5ee3545573b5e843` (main, 2026-10-02; no newer tag) | vendored copy `engines/mirofish/upstream` | see `engines/mirofish/CHANGES.md` (one file: `backend/app/utils/zep.py`) |
| AgentSociety | Apache 2.0, except `packages/agentsociety/agentsociety/commercial` (commercial license) | https://github.com/tsinghua-fib-lab/AgentSociety | commit `e7186aad430e4c392b6d1c252120bffea8d9c900` (agentsociety2 2.12.0 release; no tag) | vendored copy of `packages/agentsociety2` only, in `engines/agentsociety/upstream` | none |

Each engine folder has a `PINNED` file with the same URL, tag and commit. Moving a pin means changing that file and the
submodule or copy, re-running that engine's tests, and updating this table.

## Our own code (decided by the owner, 2026-12-05)

| Code | Licence | Files |
|---|---|---|
| MiroFish engine wrapper and its memory, `engines/mirofish/service/` and `engines/mirofish/memory/` | AGPL-3.0-only, to match the engine it sits beside | `LICENSE`, `SPDX-License-Identifier: AGPL-3.0-only` in each Python file |
| TinyTroupe, Concordia and AgentSociety wrappers, `engines/<engine>/service/` | Apache-2.0 | `LICENSE`, `NOTICE`, `SPDX-License-Identifier: Apache-2.0` in each Python file |
| Shared engine service kit, `engines/shared/` | Apache-2.0 | `LICENSE`, `NOTICE`, `license` in `pyproject.toml`, SPDX lines |
| `engines/scripts/`, `engines/docker-compose.yml` and the engine CI workflow | Apache-2.0 (SPDX lines on the scripts) | |
| Everything else: the ProveAndLaunch app | Proprietary, all rights reserved | `LICENSE.md` at the top of the repo; `"license": "UNLICENSED"` in `package.json` |

The shared kit is Apache-2.0 so the same code can run in all four services: Apache-2.0 code may be combined into the
AGPL-3.0 MiroFish engine service, and that combined service is distributed under the AGPL-3.0. The kit was not
part of the owner's decision; Apache-2.0 matches the three Apache wrappers and is the one licence that works with
all four services. The public repository makes the code visible, but `LICENSE.md` grants no rights to the app.

## TinyTroupe (MIT)

What we must do:
- Keep the copyright notice ("Copyright (c) Microsoft Corporation") and the MIT permission notice with any copy. The
  submodule carries the original LICENSE; each Docker image copies it to `/licenses/tinytroupe/LICENSE`.

Nothing else is required. MIT allows commercial use, changes and sublicensing. Microsoft's `RESPONSIBLE_AI_FAQ.md` asks
that simulated output not be presented as real people's opinions. Our research screens already plan an AI-simulation
disclaimer.

## Concordia (Apache 2.0)

What we must do:
- Ship a copy of the license with any copy or image (`/licenses/concordia/LICENSE`).
- Mark any file we change with a notice that we changed it. We change none.
- Keep any NOTICE file. The repo has none at this commit.
- Don't use Google or DeepMind trademarks to endorse ProveAndLaunch.

## MiroFish engine (AGPL-3.0)

What we must do:
- Keep the LICENSE and all copyright notices (`engines/mirofish/upstream/LICENSE`, copied into the image at
  `/licenses/mirofish/LICENSE`).
- Mark every file we change with a prominent notice and date (section 5a): the header line
  `Modified by ProveAndLaunch, <date>: <what>`, plus a row in `engines/mirofish/CHANGES.md`.
- Publish the complete source of the version we run, including our changes and the wrapper (sections 6 and 13). This
  repository is public, so `engines/mirofish` is published on every push.
- Offer that source to anyone who interacts with the modified program over a network (section 13). The MiroFish engine
  service returns `source_url` (a link to `engines/mirofish` at the running commit) on `/health` and in every run
  response.
- Never copy MiroFish engine code into ProveAndLaunch. The app talks to it only over HTTP, so the app stays a separate
  program. `tests/architecture/engines-boundary.test.ts` fails if engine code or the AGPL text appears outside
  `engines/mirofish`.

Open question for a lawyer before research goes live: businesses would see results that came from the MiroFish engine
through ProveAndLaunch, but the brief says engine names never reach them. Does the `source_url` on the service, plus a
link in the super admin console, satisfy section 13, or must businesses see a source offer too?

Third-party libraries and services the MiroFish engine uses: `camel-oasis` / `camel-ai` (Apache 2.0). The engine was
written for Zep Cloud (a hosted memory graph). We don't use it: its terms allow training on customer data (owner's
decision 2026-12-05). Our replacement, `engines/mirofish/memory/`, uses:
- `graphiti-core` 0.32.1 (Apache-2.0, https://github.com/getzep/graphiti): a library, installed from PyPI into the
  MiroFish engine image. Apache-2.0 code may be combined into the AGPL-3.0 service. Its anonymous telemetry is off.
- `neo4j` Python driver 5.28.8 (Apache-2.0).
- Neo4j Community Edition 5.26 (GPL-3.0), the official `neo4j:5.26-community` image, run unmodified as its own
  container and reached over the Bolt protocol. Nothing of it is copied into our code, so the GPL doesn't extend to
  the engine or the app. If we ever change Neo4j itself we must publish those changes.

## AgentSociety (Apache 2.0, except the commercial folder)

What we must do:
- The same Apache 2.0 duties as Concordia (`/licenses/agentsociety/LICENSE`, mark changes, no trademark use).
- Never copy, install or call `packages/agentsociety/agentsociety/commercial`. Its README says it is under a
  commercial license, for authorised users only, and it has no license file of its own. We copy only
  `packages/agentsociety2`, which carries its own Apache 2.0 LICENSE and never imports the old `agentsociety` package.
  `check_licenses.py` fails if a `commercial` folder appears under `engines/agentsociety`.

## Voice network (services/voice)

Run as separate programs beside our code (their own containers), unmodified, so their licences don't reach our code.
Versions are the Ubuntu 24.04 packages the rig tests and the images pin.

| Program | Licence | Upstream | Pinned at | How it's included | Files we changed |
|---|---|---|---|---|---|
| Kamailio (SIP edge) | GPL-2.0 | https://github.com/kamailio/kamailio | Ubuntu package `kamailio=5.7.4-1build7` | apt in `services/voice/kamailio/Dockerfile`; our config file only | none |
| rtpengine (media relay) | GPL-3.0 | https://github.com/sipwise/rtpengine | Ubuntu package `rtpengine-daemon=11.5.1.18-1ubuntu1.2` | apt in `services/voice/rtpengine/Dockerfile` | none |
| SIPp (test rig only, never deployed) | GPL-2.0 (with OpenSSL exception) | https://github.com/SIPp/sipp | Ubuntu package `sip-tester` | apt in CI | none |
| cryptography (config agent, AES-GCM) | Apache-2.0 OR BSD-3-Clause | https://github.com/pyca/cryptography | `python3-cryptography=41.0.7-4ubuntu0.4` in the image; `50.0.1` in CI | apt / pip | none |

Before the first live trunk both move to supported upstream releases (Kamailio 6.x, rtpengine LTS): see S-374 in
`docs/findings.md`. jambonz (MIT, the programmable voice layer) arrives with step 4.
