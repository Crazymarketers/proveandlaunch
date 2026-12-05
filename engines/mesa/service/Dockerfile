# syntax=docker/dockerfile:1.7
# Mesa engine service. Build context: engines/ (see engines/docker-compose.yml).
# Optional build secret "ca": an extra CA bundle for builds behind a TLS-inspecting proxy. Never baked into the image.
FROM python:3.12-slim AS service
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app
COPY mesa/service/constraints.txt /app/constraints.txt
COPY mesa/service/requirements.txt /app/service-requirements.txt
COPY shared /app/shared
RUN --mount=type=secret,id=ca,required=false sh -c '[ -s /run/secrets/ca ] && export PIP_CERT=/run/secrets/ca; \
    pip install -c /app/constraints.txt -r /app/service-requirements.txt -r /app/shared/requirements.txt /app/shared'
# Mesa's own LICENSE and NOTICE, as shipped in its wheel.
RUN mkdir -p /licenses/mesa && cp "$(python -c 'import mesa,pathlib; print(pathlib.Path(mesa.__file__).parent.parent / f"mesa-{mesa.__version__}.dist-info" / "licenses")')"/* /licenses/mesa/
COPY mesa/PINNED /app/PINNED
COPY mesa/service /app/service
RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin engine
USER 10001
WORKDIR /app/service
ENV HOME=/tmp
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/health').status==200 else 1)"
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000"]

# Runs this service's own tests in mock mode: docker build --target test ...; docker run --rm <image>
FROM service AS test
USER root
RUN --mount=type=secret,id=ca,required=false sh -c '[ -s /run/secrets/ca ] && export PIP_CERT=/run/secrets/ca; \
    pip install -c /app/constraints.txt pytest'
USER 10001
CMD ["python", "-m", "pytest", "-q", "-p", "no:cacheprovider", "/app/service/tests"]
