#!/usr/bin/env bash
# Real-model acceptance runs, one heavy engine at a time (fits a 16 GB laptop), against a local Ollama model.
#
# Usage:  bash engines/scripts/acceptance.sh [engine ...]      (default: mesa agentsociety concordia tinytroupe mirofish)
# Needs:  Docker running; Ollama on the host with the model pulled (ollama pull "${ACCEPT_MODEL:-qwen2.5:7b}");
#         Node 22 and `npm ci`. Free: no key, no paid provider. Results: reviews/engine-acceptance/
#
# Safe by design: ports on 127.0.0.1 only (8101-8105), containers named pal-accept-*, read-only with dropped
# capabilities like docker-compose.yml, removed after each run. Never deletes volumes or touches other containers.
set -euo pipefail
here="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$here"
model="${ACCEPT_MODEL:-qwen2.5:7b}"
ollama_url="${ACCEPT_OLLAMA_URL:-http://host.docker.internal:11434/v1}"
engines=("$@"); [ ${#engines[@]} -eq 0 ] && engines=(mesa agentsociety concordia tinytroupe mirofish)
# macOS ships bash 3.2 (no associative arrays).
port_of() { case "$1" in tinytroupe) echo 8101;; concordia) echo 8102;; mirofish) echo 8103;; agentsociety) echo 8104;; mesa) echo 8105;; *) echo "unknown engine $1" >&2; exit 2;; esac; }
token="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
envfile="$(mktemp)"; trap 'rm -f "$envfile"' EXIT
printf 'ENGINE_SERVICE_TOKEN=%s\nLLM_MODE=local\nLLM_BASE_URL=%s\nLLM_MODEL=%s\nLLM_EMBEDDING_MODEL=nomic-embed-text\n' "$token" "$ollama_url" "$model" > "$envfile"
curl -fsS "${ACCEPT_OLLAMA_HOST:-http://127.0.0.1:11434}/api/tags" >/dev/null || { echo "Ollama isn't answering on the host"; exit 1; }
git submodule update --init engines/tinytroupe/upstream engines/concordia/upstream
out=reviews/engine-acceptance; mkdir -p "$out"
summary="$out/SUMMARY.md"
[ -f "$summary" ] || printf '# Engine acceptance runs\n\n| Engine | Model | Outcome | Wall time (s) | When (UTC) |\n|---|---|---|---|---|\n' > "$summary"
for e in "${engines[@]}"; do
  echo "== $e: building the image (first build can take a while)"
  if ! bash engines/scripts/build.sh "$e" service > "$out/$e-build.log" 2>&1; then
    echo "| $e | $model | build failed (see $e-build.log) | - | $(date -u +%FT%TZ) |" >> "$summary"; continue
  fi
  extra=(--tmpfs /tmp); [ "$e" = mirofish ] && extra=(--tmpfs /tmp --tmpfs /app/upstream/backend/logs:uid=10001 --tmpfs /app/upstream/backend/uploads:uid=10001)
  docker rm -f "pal-accept-$e" >/dev/null 2>&1 || true
  docker run -d --name "pal-accept-$e" --env-file "$envfile" -p "127.0.0.1:$(port_of "$e"):8000" --read-only \
    --security-opt no-new-privileges:true --cap-drop ALL --add-host host.docker.internal:host-gateway "${extra[@]}" "pal-engine-$e:service" >/dev/null
  for _ in $(seq 1 60); do curl -fsS "http://127.0.0.1:$(port_of "$e")/health" >/dev/null 2>&1 && break; sleep 2; done
  start=$(date +%s)
  if ENGINE_ACCEPTANCE=1 ENGINE_ACCEPTANCE_ENGINES="$e" ENGINE_SERVICE_TOKEN="$token" npx vitest run -c vitest.acceptance.config.mts > "$out/$e-test.log" 2>&1; then r=passed; else r=failed; fi
  docker logs "pal-accept-$e" > "$out/$e-service.log" 2>&1 || true
  docker rm -f "pal-accept-$e" >/dev/null 2>&1 || true
  echo "| $e | $model | $r | $(( $(date +%s) - start )) | $(date -u +%FT%TZ) |" >> "$summary"
  echo "== $e: $r"
done
cat "$summary"
