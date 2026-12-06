#!/usr/bin/env bash
# Real-model acceptance runs, one heavy engine at a time (fits a 16 GB laptop), against a local Ollama model.
#
# Usage:  bash engines/scripts/acceptance.sh [engine ...]      (default: mesa agentsociety concordia tinytroupe mirofish)
#         bash engines/scripts/acceptance.sh media              (seeing and listening: the media service with ClamAV and a
#         vision model, then a TinyTroupe Ad test judging a real video ad. Needs macOS `say` for the spoken line and
#         ollama pull "${ACCEPT_VISION_MODEL:-qwen2.5vl:7b}". Not part of the default list.)
# Needs:  Docker running; Ollama on the host with the model pulled (ollama pull "${ACCEPT_MODEL:-qwen2.5:7b}");
#         Node 22 and `npm ci`. Free: no key, no paid provider. Results: reviews/engine-acceptance/
#
# Safe by design: ports on 127.0.0.1 only (8101-8106), containers named pal-accept-*, read-only with dropped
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
envfile="$(mktemp)"; trap 'rm -f "$envfile" "$envfile.vision"' EXIT
printf 'ENGINE_SERVICE_TOKEN=%s\nLLM_MODE=local\nLLM_BASE_URL=%s\nLLM_MODEL=%s\nLLM_EMBEDDING_MODEL=nomic-embed-text\n' "$token" "$ollama_url" "$model" > "$envfile"
curl -fsS "${ACCEPT_OLLAMA_HOST:-http://127.0.0.1:11434}/api/tags" >/dev/null || { echo "Ollama isn't answering on the host"; exit 1; }
git submodule update --init engines/tinytroupe/upstream engines/concordia/upstream
out=reviews/engine-acceptance; mkdir -p "$out"
summary="$out/SUMMARY.md"
[ -f "$summary" ] || printf '# Engine acceptance runs\n\n| Engine | Model | Outcome | Wall time (s) | When (UTC) |\n|---|---|---|---|---|\n' > "$summary"
vision="${ACCEPT_VISION_MODEL:-qwen2.5vl:7b}"
# Seeing and listening. One service at a time: the media service (with ClamAV on its own network), then TinyTroupe.
run_media() {
  local assets="$out/media-assets" net=pal-accept-scan start r
  mkdir -p "$assets"
  command -v say >/dev/null || { echo "| media | $vision | needs macOS say for the spoken line | - | $(date -u +%FT%TZ) |" >> "$summary"; return; }
  echo "== media: building the images"
  for e in media tinytroupe; do
    WHISPER_MODEL="${WHISPER_MODEL-base}" bash engines/scripts/build.sh "$e" service > "$out/$e-build.log" 2>&1 || { echo "| media | $vision | $e build failed (see $e-build.log) | - | $(date -u +%FT%TZ) |" >> "$summary"; return; }
  done
  # Test files: an 8 s video of the two test ads with a spoken line, and the same line as a voice note. ffmpeg comes from the media image.
  say -o "$assets/voice.aiff" "Every missed call is a lost booking for your clinic. Our AI receptionist answers and books it for ninety nine dollars a month."
  cp tests/acceptance/assets/ad-calm-desk.png tests/acceptance/assets/ad-lost-revenue.png "$assets/"
  docker run --rm --entrypoint ffmpeg -v "$here/$assets:/w" -w /w pal-engine-media:service -loglevel error -y \
    -loop 1 -t 4 -i ad-calm-desk.png -loop 1 -t 5 -i ad-lost-revenue.png -i voice.aiff \
    -filter_complex "[0:v][1:v]concat=n=2:v=1:a=0,scale=720:720,format=yuv420p[v]" -map "[v]" -map 2:a -c:v libx264 -c:a aac -shortest ad.mp4 > "$out/media-assets.log" 2>&1
  docker run --rm --entrypoint ffmpeg -v "$here/$assets:/w" -w /w pal-engine-media:service -loglevel error -y -i voice.aiff -c:a aac voice.m4a >> "$out/media-assets.log" 2>&1
  docker network inspect "$net" >/dev/null 2>&1 || docker network create "$net" >/dev/null
  docker rm -f pal-accept-clamav pal-accept-media >/dev/null 2>&1 || true
  docker run -d --name pal-accept-clamav --network "$net" -v pal-accept-clamav-db:/var/lib/clamav --security-opt no-new-privileges:true clamav/clamav:1.4 >/dev/null
  echo "== media: waiting for the virus scanner (first start downloads signatures, up to 10 minutes)"
  for _ in $(seq 1 120); do docker exec pal-accept-clamav clamdcheck.sh >/dev/null 2>&1 && break; sleep 5; done
  sed "s|^LLM_MODEL=.*|LLM_MODEL=$vision|" "$envfile" > "$envfile.vision"
  docker run -d --name pal-accept-media --network "$net" --env-file "$envfile.vision" -e MEDIA_CLAMD=pal-accept-clamav:3310 -e MEDIA_SCAN=required \
    -p 127.0.0.1:8106:8000 --read-only --tmpfs /tmp:size=1g --security-opt no-new-privileges:true --cap-drop ALL --add-host host.docker.internal:host-gateway pal-engine-media:service >/dev/null
  for _ in $(seq 1 60); do curl -fsS http://127.0.0.1:8106/health >/dev/null 2>&1 && break; sleep 2; done
  start=$(date +%s)
  if MEDIA_ACCEPTANCE=media MEDIA_ACCEPTANCE_ASSETS="$here/$assets" ENGINE_SERVICE_TOKEN="$token" npx vitest run -c vitest.acceptance.config.mts tests/acceptance/media.real.test.ts > "$out/media-test.log" 2>&1; then r=passed; else r=failed; fi
  docker logs pal-accept-media > "$out/media-service.log" 2>&1 || true
  docker rm -f pal-accept-media pal-accept-clamav >/dev/null 2>&1 || true
  echo "| media | $vision | $r | $(( $(date +%s) - start )) | $(date -u +%FT%TZ) |" >> "$summary"
  echo "== media: $r"
  [ "$r" = passed ] || return
  # The Ad test judging the video, with the same vision model so only one model is loaded.
  docker rm -f pal-accept-tinytroupe >/dev/null 2>&1 || true
  docker run -d --name pal-accept-tinytroupe --env-file "$envfile.vision" -p 127.0.0.1:8101:8000 --read-only --tmpfs /tmp \
    --security-opt no-new-privileges:true --cap-drop ALL --add-host host.docker.internal:host-gateway pal-engine-tinytroupe:service >/dev/null
  for _ in $(seq 1 60); do curl -fsS http://127.0.0.1:8101/health >/dev/null 2>&1 && break; sleep 2; done
  start=$(date +%s)
  if MEDIA_ACCEPTANCE=adtest ENGINE_SERVICE_TOKEN="$token" npx vitest run -c vitest.acceptance.config.mts tests/acceptance/media.real.test.ts > "$out/media-adtest-test.log" 2>&1; then r=passed; else r=failed; fi
  docker logs pal-accept-tinytroupe > "$out/media-adtest-service.log" 2>&1 || true
  docker rm -f pal-accept-tinytroupe >/dev/null 2>&1 || true
  echo "| tinytroupe (video ad) | $vision | $r | $(( $(date +%s) - start )) | $(date -u +%FT%TZ) |" >> "$summary"
  echo "== tinytroupe video ad: $r"
}

for e in "${engines[@]}"; do
  if [ "$e" = media ]; then run_media; continue; fi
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
