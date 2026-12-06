# syntax=docker/dockerfile:1.7
# Media service (research that sees and listens). Build context: engines/ (see engines/docker-compose.yml).
# Optional build secret "ca": an extra CA bundle for builds behind a TLS-inspecting proxy. Never baked into the image.
# Optional build arg WHISPER_MODEL (tiny | base | small): bakes that Faster-Whisper model into the image so speech to
# text works offline. Empty (CI default): no model, transcripts are reported as not available.
FROM python:3.12-slim AS service
ARG WHISPER_MODEL=""
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
# Debian over https (also works behind proxies that refuse plain http); the optional CA secret is used for apt too.
RUN --mount=type=secret,id=ca,required=false sh -c 'sed -i "s|http://deb.debian.org|https://deb.debian.org|g" /etc/apt/sources.list.d/debian.sources; \
    CA=""; [ -s /run/secrets/ca ] && CA="-o Acquire::https::CAInfo=/run/secrets/ca"; \
    apt-get $CA update && apt-get $CA install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*'
WORKDIR /app
COPY media/service/constraints.txt /app/constraints.txt
COPY media/service/requirements.txt /app/service-requirements.txt
COPY shared /app/shared
RUN --mount=type=secret,id=ca,required=false sh -c '[ -s /run/secrets/ca ] && export PIP_CERT=/run/secrets/ca REQUESTS_CA_BUNDLE=/run/secrets/ca; \
    pip install -c /app/constraints.txt -r /app/service-requirements.txt -r /app/shared/requirements.txt /app/shared && \
    if [ -n "$WHISPER_MODEL" ]; then python -c "from faster_whisper.utils import download_model; download_model(\"$WHISPER_MODEL\", output_dir=\"/models/whisper\")"; fi'
COPY media/PINNED /app/PINNED
COPY media/service /app/service
RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin engine
USER 10001
WORKDIR /app/service
ENV HOME=/tmp MEDIA_WHISPER_MODEL=/models/whisper HF_HUB_OFFLINE=1
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/health').status==200 else 1)"
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000"]

# Runs this service's own tests (mock model, no scanner, no network): docker build --target test ...; docker run --rm <image>
FROM service AS test
USER root
RUN --mount=type=secret,id=ca,required=false sh -c '[ -s /run/secrets/ca ] && export PIP_CERT=/run/secrets/ca; \
    pip install -c /app/constraints.txt pytest'
USER 10001
CMD ["python", "-m", "pytest", "-q", "-p", "no:cacheprovider", "/app/service/tests"]
