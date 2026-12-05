# Changes to the MiroFish engine

The MiroFish engine (https://github.com/666ghj/MiroFish) is licensed under the GNU Affero General Public
License v3.0. This folder holds a copy pinned at commit `7657031ac01184afe2cb220f5ee3545573b5e843` in
`upstream/`, and our HTTP wrapper in `service/`. Both are published in this public repository.

Every file we change in `upstream/` carries a header line `Modified by ProveAndLaunch, <date>: <what>` and a row here.

| Date | File | Change |
|---|---|---|
| 2026-12-05 | `upstream/backend/app/utils/zep.py` | `get_zep_client()` returns our self-hosted memory (`memory/`, Graphiti on Neo4j) when `MIROFISH_MEMORY=graphiti`, instead of a Zep Cloud client. Nothing else in the engine changes. |
