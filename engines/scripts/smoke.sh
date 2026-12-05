#!/usr/bin/env bash
# Start every engine service in mock mode, check /health, run one mock run each, report token usage.
# Usage: bash engines/scripts/smoke.sh   (exit 0 = all healthy and every run reached a final state)
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
cd "$here"
if [ ! -f .env ]; then
  printf 'ENGINE_SERVICE_TOKEN=%s\nLLM_MODE=mock\n' "$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')" > .env
  echo "created engines/.env with a random token (mock mode)"
fi
if ! grep -q '^NEO4J_PASSWORD=.' .env; then
  sed -i '/^NEO4J_PASSWORD=/d' .env
  printf 'NEO4J_PASSWORD=%s\n' "$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')" >> .env
  echo "added a random NEO4J_PASSWORD to engines/.env"
fi
token="$(grep '^ENGINE_SERVICE_TOKEN=' .env | cut -d= -f2-)"
tenant="11111111-1111-4111-8111-111111111111"
compose=(docker compose -f "$here/docker-compose.yml")
"${compose[@]}" up -d ${SMOKE_BUILD:+--build}

declare -A port=([tinytroupe]=8101 [concordia]=8102 [mirofish]=8103 [agentsociety]=8104 [mesa]=8105)
declare -A scenario=([tinytroupe]=focus_group [concordia]=buyer_conversation [mirofish]=graph [agentsociety]=public_goods [mesa]=adoption)
declare -A inputs=(
  [tinytroupe]='{"pitch":"A tea subscription for offices","question":"Would you buy it?","personas":[{"name":"Ada"},{"name":"Bo"}]}'
  [concordia]='{"product":"A tea subscription for offices","buyer_profile":"Office manager","turns":2}'
  [mirofish]='{"seed_text":"Acme sells tea subscriptions to offices.","goal":"Who would buy?"}'
  [agentsociety]='{"agents":2,"rounds":1}'
  [mesa]='{"stated":[0.2,0.4],"quarters":4}'
)
fail=0
printf '%-13s %-9s %-10s %-10s %s\n' engine health run tokens calls
for e in tinytroupe concordia mirofish agentsociety mesa; do
  url="http://127.0.0.1:${port[$e]}"
  health=down
  for _ in $(seq 1 60); do
    health="$(curl -fsS "$url/health" 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])' 2>/dev/null || echo down)"
    [ "$health" != down ] && break
    sleep 2
  done
  status=none tokens=0 calls=0
  if [ "$health" != down ]; then
    rid="$(curl -fsS -X POST "$url/runs" -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
      -d "{\"tenant_id\":\"$tenant\",\"scenario\":\"${scenario[$e]}\",\"inputs\":${inputs[$e]},\"limits\":{\"max_seconds\":300}}" \
      | python3 -c 'import json,sys; print(json.load(sys.stdin)["run_id"])')"
    for _ in $(seq 1 160); do
      body="$(curl -fsS "$url/runs/$rid" -H "Authorization: Bearer $token" -H "X-Tenant-Id: $tenant")"
      status="$(echo "$body" | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])')"
      case "$status" in succeeded|failed|stopped|cancelled) break;; esac
      sleep 2
    done
    tokens="$(echo "$body" | python3 -c 'import json,sys; print(json.load(sys.stdin)["usage"]["total_tokens"])')"
    calls="$(echo "$body" | python3 -c 'import json,sys; print(json.load(sys.stdin)["usage"]["llm_calls"])')"
  fi
  printf '%-13s %-9s %-10s %-10s %s\n' "$e" "$health" "$status" "$tokens" "$calls"
  case "$health" in ok|degraded) ;; *) fail=1;; esac
  case "$status" in succeeded|failed|stopped) ;; *) fail=1;; esac
done
echo
echo "llm.usage log lines per engine:"
for e in tinytroupe concordia mirofish agentsociety mesa; do
  printf '  %-13s %s\n' "$e" "$("${compose[@]}" logs --no-log-prefix "$e" 2>/dev/null | grep -c '"event": "llm.usage"' || true)"
done
[ "${SMOKE_KEEP:-}" = 1 ] || "${compose[@]}" down
exit $fail
