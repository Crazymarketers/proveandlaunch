#!/usr/bin/env bash
# Build one engine image: scripts/build.sh <engine> [target]. Run from anywhere.
# Set EXTRA_CA_CERT to a CA bundle path if your network inspects TLS (passed as a build secret, never stored).
set -euo pipefail
engine="$1"; target="${2:-service}"
here="$(cd "$(dirname "$0")/.." && pwd)"
args=(--target "$target" -t "pal-engine-$engine:$target" -f "$here/$engine/service/Dockerfile")
if [ -n "${EXTRA_CA_CERT:-}" ]; then args+=(--secret "id=ca,src=$EXTRA_CA_CERT"); fi
if [ -n "${HTTPS_PROXY:-}" ]; then args+=(--network host --build-arg "HTTPS_PROXY=$HTTPS_PROXY" --build-arg "HTTP_PROXY=${HTTP_PROXY:-$HTTPS_PROXY}"); fi
# Media service only: the speech-to-text model baked into the image (tiny | base | small; the Dockerfile default is none).
if [ -n "${WHISPER_MODEL+x}" ]; then args+=(--build-arg "WHISPER_MODEL=$WHISPER_MODEL"); fi
if [ -n "${TORCH_INDEX_URL+x}" ]; then args+=(--build-arg "TORCH_INDEX_URL=$TORCH_INDEX_URL"); fi
docker build "${args[@]}" "$here"
