# SPDX-License-Identifier: Apache-2.0
"""The HTTP service every engine shares: /health and /runs (see engines/README.md for the contract)."""
from __future__ import annotations

import hmac
import json
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Callable

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, SecretStr, ValidationError, field_validator

from .config import Settings
from .context import Asset, ScenarioSpec
from .gateway import HOST, GatewayServer, build_gateway_app
from .hardening import harden_service_process
from .runs import RunRegistry

SERVICE_VERSION = "1.0.0"
MAX_BODY = 256 * 1024
MAX_ASSET = 8 * 1024 * 1024
MAX_ASSETS_TOTAL = 64 * 1024 * 1024
MAX_ASSET_INDEX = 19
RETRY_AFTER = "30"
ASSET_TYPES = {"image/png": ("png", (b"\x89PNG\r\n\x1a\n",)),
               "image/jpeg": ("jpg", (b"\xff\xd8\xff",)),
               "image/webp": ("webp", ())}


class Limits(BaseModel):
    """Per-run limits the app sets: most tokens and seconds a run may use."""
    max_tokens: int | None = Field(default=None, ge=1, le=5_000_000)
    max_seconds: int = Field(default=600, ge=1, le=6 * 3600)


MODEL_NAME = r"^[A-Za-z0-9][A-Za-z0-9._:/@-]*$"


class LlmCredentials(BaseModel):
    """The model the app's super admin chose, sent with each run in LLM_MODE=app. Held in memory for the run only."""
    base_url: str = Field(min_length=8, max_length=300)
    api_key: SecretStr = Field(min_length=16, max_length=400)
    model: str = Field(min_length=1, max_length=100, pattern=MODEL_NAME)
    embedding_model: str = Field(default="", max_length=100, pattern=r"^$|" + MODEL_NAME[1:])

    @field_validator("base_url")
    @classmethod
    def https_only(cls, v: str) -> str:
        from urllib.parse import urlsplit
        parts = urlsplit(v)
        if parts.scheme != "https" or not parts.hostname or parts.username or parts.password or parts.query or parts.fragment:
            raise ValueError("must be an https address with no user name, password, query or fragment")
        return v.rstrip("/")


class RunCreate(BaseModel):
    """A request to start a run: the business, the scenario, its inputs and limits. The business id is required so every run is tied to one business."""
    tenant_id: uuid.UUID
    scenario: str = Field(min_length=1, max_length=100)
    inputs: dict = Field(default_factory=dict)
    limits: Limits = Field(default_factory=Limits)
    start: bool = True
    llm: LlmCredentials | None = None


def _error(status: int, code: str, message: str, headers: dict | None = None) -> JSONResponse:
    return JSONResponse({"error": code, "message": message}, status_code=status, headers=headers)


def _not_found() -> JSONResponse:
    return _error(404, "not_found", "No run with that id.")


def _magic_ok(content_type: str, data: bytes) -> bool:
    if content_type == "image/webp":
        return len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP"
    return any(data.startswith(m) for m in ASSET_TYPES[content_type][1])


def read_pinned(path: Path) -> dict[str, str]:
    """Reads the PINNED file (upstream source and commit), so results say exactly which engine version ran."""
    pairs = (line.split("=", 1) for line in path.read_text().splitlines() if "=" in line)
    return {k.strip(): v.strip() for k, v in pairs}


def create_app(engine_id: str, scenarios: dict[str, ScenarioSpec], pinned_file: Path, source_url: str,
               health_checks: Callable[[Settings], list[str]] = lambda s: [], *, settings: Settings | None = None,
               gateway_port: int = 8099, clock: Callable[[], float] = time.time,
               stop_grace_seconds: float = 10.0) -> FastAPI:
    """Builds an engine service: token auth, run lifecycle, limits, metering gateway and health. Every engine uses this so they all behave the same."""
    settings = settings or Settings.from_env()
    harden_service_process()
    commit = read_pinned(pinned_file).get("commit", "unknown")
    registry = RunRegistry(engine_id, scenarios, clock, stop_grace_seconds)
    registry.llm_model, registry.embedding_model = settings.llm_model, settings.llm_embedding_model

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        gateway = GatewayServer(build_gateway_app(registry, settings), gateway_port)
        gateway.start()
        registry.gateway_url = f"http://{HOST}:{gateway.port}/v1"
        app.state.gateway_url, app.state.gateway_host = registry.gateway_url, HOST
        try:
            yield
        finally:
            for run in list(registry.runs.values()):
                if run.status == "running":
                    registry.request_stop(run, "cancel")
            gateway.stop()

    app = FastAPI(title=f"{engine_id} engine service", version=SERVICE_VERSION, lifespan=lifespan,
                  docs_url=None, redoc_url=None, openapi_url=None)
    app.state.registry = registry

    def authorised(request: Request) -> bool:
        header = request.headers.get("authorization", "")
        token = header[7:] if header.lower().startswith("bearer ") else ""
        return hmac.compare_digest(token.encode(), settings.service_token.encode())

    def tenant(request: Request) -> str | None:
        value = request.headers.get("x-tenant-id", "")
        try:
            return str(uuid.UUID(value))
        except ValueError:
            return None

    def view(run) -> dict:
        with registry.lock:
            return {"run_id": run.run_id, "status": run.status, "phase": run.phase, "partial": run.partial,
                    "result": run.result, "error": run.error, "usage": run.usage.as_dict(), "source_url": source_url}

    @app.get("/health")
    def health():
        issues = list(health_checks(settings))
        return {"status": "degraded" if issues else "ok", "engine": engine_id, "version": SERVICE_VERSION,
                "upstream_commit": commit, "llm_mode": settings.llm_mode, "source_url": source_url, "issues": issues}

    @app.post("/runs")
    async def create_run(request: Request):
        if not authorised(request):
            return _error(401, "unauthorized", "Missing or wrong service token.")
        declared = request.headers.get("content-length")
        if declared and declared.isdigit() and int(declared) > MAX_BODY:
            return _error(413, "too_large", "Request body is over 256 KB.")
        raw = await request.body()
        if len(raw) > MAX_BODY:
            return _error(413, "too_large", "Request body is over 256 KB.")
        try:
            req = RunCreate.model_validate(json.loads(raw or b"{}"))
        except (ValueError, ValidationError) as e:
            return _error(422, "invalid_request", _summarise(e))
        if settings.llm_mode == "app" and req.llm is None:
            return _error(422, "llm_not_configured", "This service needs the model settings with each run.")
        if settings.llm_mode != "app" and req.llm is not None:
            return _error(422, "credentials_not_accepted", "This service uses its own model settings.")
        spec = scenarios.get(req.scenario)
        if spec is None:
            return _error(422, "unknown_scenario", "That scenario is not offered by this service.")
        try:
            spec.inputs.model_validate(req.inputs)
        except ValidationError as e:
            return _error(422, "invalid_inputs", _summarise(e))
        max_tokens = req.limits.max_tokens or settings.run_max_tokens_default
        with registry.lock:
            if req.start and registry.active() is not None:
                return _error(429, "busy", "Another run is in progress. Try again shortly.", {"Retry-After": RETRY_AFTER})
            run = registry.create(str(req.tenant_id), req.scenario, req.inputs, max_tokens, req.limits.max_seconds,
                                  llm=req.llm)
            if req.start:
                registry.start(run)
        return JSONResponse({"run_id": run.run_id, "status": run.status}, status_code=202)

    @app.get("/runs/{run_id}")
    def get_run(run_id: str, request: Request):
        if not authorised(request):
            return _error(401, "unauthorized", "Missing or wrong service token.")
        run = registry.get(run_id, tenant(request))
        return view(run) if run else _not_found()

    @app.post("/runs/{run_id}/start")
    def start_run(run_id: str, request: Request):
        if not authorised(request):
            return _error(401, "unauthorized", "Missing or wrong service token.")
        run = registry.get(run_id, tenant(request))
        if run is None:
            return _not_found()
        with registry.lock:
            if run.status != "created":
                return _error(409, "not_startable", "Only a run that has not started can be started.")
            if registry.active() is not None:
                return _error(429, "busy", "Another run is in progress. Try again shortly.", {"Retry-After": RETRY_AFTER})
            registry.start(run)
        return JSONResponse({"run_id": run.run_id, "status": run.status}, status_code=202)

    @app.post("/runs/{run_id}/cancel")
    def cancel_run(run_id: str, request: Request):
        if not authorised(request):
            return _error(401, "unauthorized", "Missing or wrong service token.")
        run = registry.get(run_id, tenant(request))
        if run is None:
            return _not_found()
        code = registry.cancel(run)
        return JSONResponse(view(run), status_code=code)

    @app.put("/runs/{run_id}/assets/{n}")
    async def put_asset(run_id: str, n: int, request: Request):
        if not authorised(request):
            return _error(401, "unauthorized", "Missing or wrong service token.")
        run = registry.get(run_id, tenant(request))
        if run is None or not 0 <= n <= MAX_ASSET_INDEX:
            return _not_found()
        if run.status != "created":
            return _error(409, "not_accepting_assets", "Assets can only be added before the run starts.")
        content_type = request.headers.get("content-type", "").split(";")[0].strip().lower()
        if content_type not in ASSET_TYPES:
            return _error(415, "unsupported_type", "Assets must be PNG, JPEG or WebP images.")
        declared = request.headers.get("content-length")
        if declared and declared.isdigit() and int(declared) > MAX_ASSET:
            return _error(413, "too_large", "Each asset must be 8 MB or less.")
        data = bytearray()
        async for chunk in request.stream():
            data += chunk
            if len(data) > MAX_ASSET:
                return _error(413, "too_large", "Each asset must be 8 MB or less.")
        if not _magic_ok(content_type, bytes(data)):
            return _error(415, "unsupported_type", "The file is not the image type it claims to be.")
        with registry.lock:
            others = sum(a.path.stat().st_size for k, a in run.assets.items() if k != n and a.path.exists())
            if others + len(data) > MAX_ASSETS_TOTAL:
                return _error(413, "too_large", "A run's assets must total 64 MB or less.")
            folder = run.workdir / "assets"
            folder.mkdir(exist_ok=True)
            path = folder / f"{n}.{ASSET_TYPES[content_type][0]}"
            for old in folder.glob(f"{n}.*"):
                old.unlink()
            path.write_bytes(bytes(data))
            run.assets[n] = Asset(n=n, path=path, content_type=content_type)
        return JSONResponse({"n": n, "bytes": len(data), "content_type": content_type}, status_code=201)

    return app


def _summarise(e: Exception) -> str:
    if isinstance(e, ValidationError):
        return "; ".join(f"{'.'.join(str(p) for p in err['loc']) or 'body'}: {err['msg']}" for err in e.errors()[:10])
    return "Request body must be valid JSON."
