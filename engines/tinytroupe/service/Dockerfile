# syntax=docker/dockerfile:1.7
# TinyTroupe engine service. Build context: engines/ (see engines/docker-compose.yml).
# Optional build secret "ca": an extra CA bundle for builds behind a TLS-inspecting proxy. Never baked into the image.
FROM python:3.12-slim AS base
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app
COPY tinytroupe/service/constraints.txt /app/constraints.txt
COPY tinytroupe/service/engine-deps.txt /app/engine-deps.txt
RUN --mount=type=secret,id=ca,required=false sh -c '[ -s /run/secrets/ca ] && export PIP_CERT=/run/secrets/ca; \
    pip install -c /app/constraints.txt -r /app/engine-deps.txt'
COPY tinytroupe/upstream /app/upstream
# --no-deps: the dependency list above is TinyTroupe's own, minus torch-pulling extras (see engine-deps.txt).
RUN pip install --no-deps /app/upstream
RUN mkdir -p /licenses/tinytroupe && cp /app/upstream/LICENSE /licenses/tinytroupe/LICENSE
# Bake tiktoken's encodings into the image so token counting works without network access at run time.
ENV TIKTOKEN_CACHE_DIR=/app/tiktoken-cache
RUN --mount=type=secret,id=ca,required=false sh -c '[ -s /run/secrets/ca ] && export SSL_CERT_FILE=/run/secrets/ca REQUESTS_CA_BUNDLE=/run/secrets/ca; \
    pip install -c /app/constraints.txt tiktoken && python -c "import tiktoken; [tiktoken.get_encoding(n) for n in (\"cl100k_base\", \"o200k_base\")]" \
    || echo "tiktoken encodings not baked (download blocked); token estimates fall back to characters/4"' \
    && mkdir -p /app/tiktoken-cache && chmod -R a+rX /app/tiktoken-cache

# Runs TinyTroupe's own tests (Task 4 proof). Not used in production.
FROM base AS proof
COPY shared /app/shared
RUN --mount=type=secret,id=ca,required=false sh -c '[ -s /run/secrets/ca ] && export PIP_CERT=/run/secrets/ca; \
    pip install -c /app/constraints.txt -r /app/shared/requirements.txt /app/shared'
WORKDIR /app/upstream/tests

FROM base AS service
COPY shared /app/shared
COPY tinytroupe/service/requirements.txt /app/service-requirements.txt
RUN --mount=type=secret,id=ca,required=false sh -c '[ -s /run/secrets/ca ] && export PIP_CERT=/run/secrets/ca; \
    pip install -c /app/constraints.txt -r /app/service-requirements.txt /app/shared'
COPY tinytroupe/PINNED /app/PINNED
COPY tinytroupe/service /app/service
RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin engine && chown -R 10001 /app/upstream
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
CMD ["python", "-m", "pytest", "-q", "-p", "no:cacheprovider", "/app/service/tests", "/app/service/scenarios/ad_test/tests"]
