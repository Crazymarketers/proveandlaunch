# SPDX-License-Identifier: Apache-2.0
"""Media service (HTTP only; ProveAndLaunch never imports this).

The shared kit gives /health and /runs. This service adds one route for the file itself, because a video is far
bigger than the kit's 8 MB image assets:

  PUT /runs/{run_id}/media/parts/{n}   the file's parts in order (0, 1, 2 ...), each at most 8 MB, raw bytes, before
                                        the run starts. The total may not exceed the `bytes` the run was created with.

Flow: POST /runs {"scenario": "analyse", "start": false, "inputs": {kind, mime, bytes, quality}} → PUT every part →
POST /runs/{id}/start → GET /runs/{id} until it finishes. The result is the creative evidence record.
"""
import hmac
import os
import uuid
from pathlib import Path

from fastapi import Request
from fastapi.responses import JSONResponse

from engine_service import ScenarioSpec, Settings, create_app
from media_core import analyse
from media_core.sniff import LIMITS

SOURCE_URL = "https://github.com/Crazymarketers/proveandlaunch/tree/main/engines/media"
PART_BYTES = 8 * 1024 * 1024


def _run(inputs: analyse.AnalyseInputs, ctx) -> dict:
    return analyse.run(inputs, ctx)


SCENARIOS = {"analyse": ScenarioSpec(run=_run, inputs=analyse.AnalyseInputs)}


def health_checks(settings: Settings) -> list[str]:
    issues = []
    if os.environ.get("MEDIA_SCAN", "required") == "off":
        issues.append("virus scan is off (MEDIA_SCAN=off): local testing only")
    model = os.environ.get("MEDIA_WHISPER_MODEL", "")
    if not (model and Path(model).is_dir()):
        issues.append("speech-to-text model not installed (MEDIA_WHISPER_MODEL): no transcripts")
    return issues


def build(settings: Settings | None = None, **kw):
    settings = settings or Settings.from_env()
    app = create_app("media", SCENARIOS, Path(os.environ.get("ENGINE_PINNED_FILE", "/app/PINNED")), SOURCE_URL,
                     health_checks, settings=settings, **kw)
    registry = app.state.registry

    def error(status: int, code: str, message: str) -> JSONResponse:
        return JSONResponse({"error": code, "message": message}, status_code=status)

    @app.put("/runs/{run_id}/media/parts/{n}")
    async def put_part(run_id: str, n: int, request: Request):
        header = request.headers.get("authorization", "")
        token = header[7:] if header.lower().startswith("bearer ") else ""
        if not hmac.compare_digest(token.encode(), settings.service_token.encode()):
            return error(401, "unauthorized", "Missing or wrong service token.")
        try:
            tenant = str(uuid.UUID(request.headers.get("x-tenant-id", "")))
        except ValueError:
            tenant = None
        run = registry.get(run_id, tenant)
        if run is None or run.scenario != "analyse":
            return error(404, "not_found", "No run with that id.")
        if run.status != "created":
            return error(409, "not_accepting_media", "The file can only be sent before the run starts.")
        declared = int(run.inputs.get("bytes") or 0)
        cap = min(declared, LIMITS.get(str(run.inputs.get("kind")), (0, None))[0])
        src = run.workdir / analyse.SOURCE
        src.parent.mkdir(exist_ok=True)
        have = src.stat().st_size if src.exists() else 0
        if n != have // PART_BYTES or have % PART_BYTES:
            return error(409, "out_of_order", f"Send part {have // PART_BYTES} next.")
        data = bytearray()
        async for chunk in request.stream():
            data += chunk
            if len(data) > PART_BYTES or have + len(data) > cap:
                return error(413, "too_large", "That part makes the file bigger than it was declared.")
        if not data:
            return error(422, "empty", "That part is empty.")
        with src.open("ab") as f:
            f.write(data)
        return JSONResponse({"n": n, "received": have + len(data), "of": declared}, status_code=201)

    return app


app = build() if os.environ.get("ENGINE_SERVICE_TOKEN") else None
