# syntax=docker/dockerfile:1.7
# MiroFish engine service (AGPL-3.0, like everything under engines/mirofish). Build context: engines/.
# Optional build secret "ca": an extra CA bundle for builds behind a TLS-inspecting proxy. Never baked into the image.
FROM python:3.11-slim AS base
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app
COPY mirofish/service/constraints.txt /app/constraints.txt
COPY mirofish/upstream/backend/requirements.txt /app/engine-requirements.txt
# camel-oasis pulls torch through sentence-transformers. By default take the CPU-only wheel (about 200 MB instead
# of several GB of GPU libraries). Pass --build-arg TORCH_INDEX_URL= to fall back to PyPI's default wheel.
ARG TORCH_INDEX_URL=https://download.pytorch.org/whl/cpu
RUN --mount=type=secret,id=ca,required=false sh -c '[ -s /run/secrets/ca ] && export PIP_CERT=/run/secrets/ca; \
    if [ -n "$TORCH_INDEX_URL" ]; then pip install --index-url "$TORCH_INDEX_URL" torch; fi'
# psutil (through camel-ai) has no Linux arm64 wheel at its pinned version, so Apple Silicon builds compile it: add a
# compiler there for this one step, then remove it again. amd64 takes the wheel and skips this.
RUN --mount=type=secret,id=ca,required=false sh -c '[ -s /run/secrets/ca ] && export PIP_CERT=/run/secrets/ca; \
    arch="$(dpkg --print-architecture)"; \
    if [ "$arch" != amd64 ]; then apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev; fi; \
    pip install -c /app/constraints.txt -r /app/engine-requirements.txt && \
    if [ "$arch" != amd64 ]; then apt-get purge -y --auto-remove gcc libc6-dev && rm -rf /var/lib/apt/lists/*; fi'
COPY mirofish/upstream /app/upstream
# Our own memory (Graphiti on a self-hosted Neo4j) in place of Zep Cloud. camel-oasis pins neo4j==5.23.0, Graphiti needs
# 5.26+, so this step drops that one pin from the constraints. Telemetry off: business data stays on our machines.
COPY mirofish/memory /app/memory
RUN --mount=type=secret,id=ca,required=false sh -c '[ -s /run/secrets/ca ] && export PIP_CERT=/run/secrets/ca; \
    grep -v "^neo4j==" /app/constraints.txt > /tmp/memory-constraints.txt \
    && pip install -c /tmp/memory-constraints.txt -r /app/memory/requirements.txt /app/memory && rm /tmp/memory-constraints.txt'
ENV GRAPHITI_TELEMETRY_ENABLED=false
RUN mkdir -p /licenses/mirofish && cp /app/upstream/LICENSE /licenses/mirofish/LICENSE
# Bake tiktoken's encodings into the image so token counting works without network access at run time.
ENV TIKTOKEN_CACHE_DIR=/app/tiktoken-cache
RUN --mount=type=secret,id=ca,required=false sh -c '[ -s /run/secrets/ca ] && export SSL_CERT_FILE=/run/secrets/ca REQUESTS_CA_BUNDLE=/run/secrets/ca; \
    pip install -c /app/constraints.txt tiktoken && python -c "import tiktoken; [tiktoken.get_encoding(n) for n in (\"cl100k_base\", \"o200k_base\")]" \
    || echo "tiktoken encodings not baked (download blocked); token estimates fall back to characters/4"' \
    && mkdir -p /app/tiktoken-cache && chmod -R a+rX /app/tiktoken-cache

# Runs the MiroFish engine's own tests (Task 4 proof). Not used in production.
FROM base AS proof
COPY shared /app/shared
RUN --mount=type=secret,id=ca,required=false sh -c '[ -s /run/secrets/ca ] && export PIP_CERT=/run/secrets/ca; \
    pip install -c /app/constraints.txt pytest pytest-asyncio -r /app/shared/requirements.txt /app/shared'
WORKDIR /app/upstream/backend

FROM base AS service
COPY shared /app/shared
COPY mirofish/service/requirements.txt /app/service-requirements.txt
RUN --mount=type=secret,id=ca,required=false sh -c '[ -s /run/secrets/ca ] && export PIP_CERT=/run/secrets/ca; \
    pip install -c /app/constraints.txt -r /app/service-requirements.txt /app/shared'
COPY mirofish/PINNED /app/PINNED
COPY mirofish/service /app/service
RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin engine \
    && mkdir -p /app/upstream/backend/logs /app/upstream/backend/uploads \
    && chown 10001 /app/upstream/backend/logs /app/upstream/backend/uploads
USER 10001
WORKDIR /app/service
ENV HOME=/tmp
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/health').status==200 else 1)"
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000"]

# Runs this service's own tests in mock mode: docker build --target test ...; docker run --rm <image>
FROM service AS test
USER root
RUN --mount=type=secret,id=ca,required=false sh -c '[ -s /run/secrets/ca ] && export PIP_CERT=/run/secrets/ca; \
    pip install -c /app/constraints.txt pytest'
USER 10001
CMD ["python", "-m", "pytest", "-q", "-p", "no:cacheprovider", "/app/service/tests", "/app/memory/tests"]
