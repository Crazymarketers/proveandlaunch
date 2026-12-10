# syntax=docker/dockerfile:1.7
# Department head planner (LangGraph). Build context: services/agents-orchestrator.
#   docker build -t agents-orchestrator services/agents-orchestrator
#   docker run --rm -p 127.0.0.1:8210:8000 -e ORCHESTRATOR_TOKEN=$(openssl rand -hex 32) agents-orchestrator
FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app
COPY requirements.txt /app/requirements.txt
RUN --mount=type=secret,id=ca,required=false sh -c '[ -s /run/secrets/ca ] && export PIP_CERT=/run/secrets/ca; pip install -r /app/requirements.txt'
COPY app.py /app/app.py
RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin planner
USER 10001
ENV HOME=/tmp
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/health').status==200 else 1)"
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000"]
