# Deployment

**Nothing in this branch deploys to production.** Production needs the owner's explicit approval.

## Local (today)
```bash
cp engines/.env.example engines/.env      # fill NEO4J_PASSWORD, ENGINE_SERVICE_TOKEN (32+ chars)
npm run engines:up                         # docker compose, ports 8101-8105 on 127.0.0.1
bash engines/scripts/smoke.sh              # health + one mock run per engine
```

| Engine | Port | App env var |
|---|---|---|
| TinyTroupe | 8101 | `RESEARCH_TINYTROUPE_URL` |
| Concordia | 8102 | `RESEARCH_CONCORDIA_URL` |
| MiroFish engine | 8103 | `RESEARCH_MIROFISH_URL` (+ `RESEARCH_REACTION_LIVE=true`) |
| AgentSociety 2 | 8104 | `RESEARCH_AGENTSOCIETY_URL` |
| Mesa | 8105 | `RESEARCH_MESA_URL` |

Routing: the app uses an engine only when its URL and `ENGINE_SERVICE_TOKEN` are set. `RESEARCH_ENGINE_MARKET=mesa`
switches Market from AgentSociety to Mesa. A 503 fails the run; there is no silent demo fallback.

LLM modes (`LLM_MODE`): `mock` (default, no model), `local` (Ollama on the host), `app` (the model chosen in
Console → Research AI model, sent per run, https only).

## Real-model acceptance runs
```bash
ollama pull qwen2.5:7b && ollama pull nomic-embed-text
bash engines/scripts/acceptance.sh         # builds, runs, tests and removes each engine in turn
```
Results land in `reviews/engine-acceptance/<engine>-<model>.json`; copy the numbers into `TEST-RESULTS.md` and
`HARDWARE-BENCHMARKS.md`.

## Database
Migration `0050_research_engine_registry.sql` adds the Mesa row to `research.engines`. Apply with the other
pending migrations through the "Deploy database changes to Supabase" thread. Merge order 50 → 52 (0049) → 53 (0050).

## Production (needs approval)
Open choices for the owner: where engines run (a VM with Docker, or a container host), private network between the
Worker and engines, the AI model and budget. Before production: fix MiroFish image vulnerabilities, AGPL §13 view,
set secrets in Cloudflare (never in the repo), calibrate token costs from real runs.
