# SPDX-License-Identifier: Apache-2.0
"""Loopback, OpenAI-compatible metering gateway.

Engines are pointed here instead of at the provider. It holds the real key, forwards calls (or answers as the
mock model), counts tokens against the run that owns the calling key and refuses calls once that run has
ended or its token budget is spent. It listens on 127.0.0.1 only. Each run gets its own internal key, so a
process left over from one run can never spend another run's (or another tenant's) budget.
"""
from __future__ import annotations

import asyncio
import json
import socket
import threading
import time

import httpx
import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response

from . import mock_model
from .config import Settings
from .runs import RunRegistry
from .tokens import estimate, messages_text
from .usage_log import emit

HOST = "127.0.0.1"
# Fields some hosted models accept that local servers (Ollama) refuse with a 400, e.g. sent by upstream Concordia.
LOCAL_UNSUPPORTED = ("reasoning_effort", "verbosity")
# Answers that mean "busy, ask again": nothing was generated, so asking again never pays twice for one answer. A 500, a
# 502 (a proxy giving up on a provider that may have finished) or a timeout is not here: that work may be done and charged.
BUSY = (429, 503, 529)
RETRY_WAITS = (2.0, 8.0)  # seconds before the second and third try
MAX_WAIT = 30.0  # a provider asking for longer would leave a run sitting on its time limit


def upstream_body(body: dict, mode: str) -> dict:
    """The request as forwarded upstream: in local mode, without the fields local model servers reject."""
    if mode != "local":
        return body
    return {k: v for k, v in body.items() if k not in LOCAL_UNSUPPORTED}


def retry_wait(answer: httpx.Response, default: float) -> float:
    """Seconds to wait before asking a busy provider again: what it asked for, within reason, else ours."""
    try:
        return min(MAX_WAIT, max(0.0, float(answer.headers["retry-after"])))
    except (KeyError, ValueError):  # not sent, or sent as a date
        return default


def _err(status: int, code: str) -> JSONResponse:
    return JSONResponse({"error": {"message": code, "type": code, "code": code}}, status_code=status)


def build_gateway_app(registry: RunRegistry, settings: Settings) -> FastAPI:
    """The metering gateway between engine code and the model: counts every token per run, enforces the run's limits and holds the real key, so engine code never sees it."""
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    def caller(request: Request):
        """The running run whose key the caller presents, or None (wrong key, or that run has ended)."""
        header = request.headers.get("authorization", "")
        token = header[7:] if header.lower().startswith("bearer ") else request.headers.get("api-key", "")
        return registry.run_for_key(token)

    def upstream(run) -> tuple[str, str]:
        """Where this run's calls go: the app's model settings in app mode, else the service's own."""
        llm = run.llm
        if settings.llm_mode == "app" and llm is not None:
            return llm.base_url, llm.api_key.get_secret_value()
        return settings.llm_base_url, settings.llm_api_key

    async def forward(run, path: str, body: dict) -> httpx.Response:
        """Sends one call on, asking again when the provider is only busy: a run makes hundreds of calls, and one
        rate-limit answer must not throw away everything it has already paid for."""
        base, key = upstream(run)
        async with httpx.AsyncClient(timeout=settings.upstream_timeout) as client:
            for wait in (*RETRY_WAITS, None):
                answer = await client.post(f"{base}/{path}", json=upstream_body(body, settings.llm_mode), headers={"Authorization": f"Bearer {key}"})
                if answer.status_code not in BUSY or wait is None:
                    break
                emit("llm.upstream_retry", engine=registry.engine_id, run_id=run.run_id, status=answer.status_code)
                await asyncio.sleep(retry_wait(answer, wait))
                if not registry.budget_left(run):  # cancelled, timed out or spent while waiting
                    break
            return answer

    def app_model(run, kind: str) -> str | None:
        """In app mode the super admin's choice wins over whatever model the engine asks for."""
        if settings.llm_mode != "app" or run.llm is None:
            return None
        return run.llm.model if kind == "chat" else run.llm.embedding_model

    @app.get("/v1/models")
    async def models(request: Request):
        if caller(request) is None:
            return _err(401, "unauthorized")
        return {"object": "list", "data": [{"id": settings.llm_model, "object": "model"},
                                           {"id": settings.llm_embedding_model, "object": "model"}]}

    @app.post("/v1/chat/completions")
    async def chat(request: Request):
        run = caller(request)
        if run is None:
            return _err(401, "unauthorized")
        if not registry.budget_left(run):
            return _err(429, "budget_exhausted")
        body = await request.json()
        stream = bool(body.get("stream"))
        forced = app_model(run, "chat")
        if forced:
            body = {**body, "model": forced}
        model = body.get("model") or settings.llm_model
        if settings.llm_mode == "mock":
            if stream:
                registry.record_usage(run, model, 10, 2, False)
                return Response(mock_model.chat_stream(body), media_type="text/event-stream")
            reply = mock_model.chat(body)
            registry.record_usage(run, model, 10, 2, False)
            return reply
        if stream:
            body = {**body, "stream_options": {**(body.get("stream_options") or {}), "include_usage": True}}
        try:
            upstream = await forward(run, "chat/completions", body)
        except httpx.HTTPError as e:
            emit("llm.upstream_error", engine=registry.engine_id, run_id=run.run_id, kind=type(e).__name__)
            return _err(502, "upstream_error")
        if upstream.status_code != 200:
            emit("llm.upstream_error", engine=registry.engine_id, run_id=run.run_id, status=upstream.status_code)
            return _err(502 if upstream.status_code >= 500 else upstream.status_code, "upstream_error")
        if stream:
            text, usage = _parse_sse(upstream.text)
            if usage:
                registry.record_usage(run, model, usage.get("prompt_tokens", 0), usage.get("completion_tokens", 0), False)
            else:
                registry.record_usage(run, model, estimate(messages_text(body.get("messages"))), estimate(text), True)
            return Response(upstream.text, media_type="text/event-stream")
        data = upstream.json()
        usage = data.get("usage") or {}
        if usage:
            registry.record_usage(run, model, usage.get("prompt_tokens", 0), usage.get("completion_tokens", 0), False)
        else:
            content = "".join((c.get("message") or {}).get("content") or "" for c in data.get("choices", []))
            registry.record_usage(run, model, estimate(messages_text(body.get("messages"))), estimate(content), True)
        return data

    @app.post("/v1/embeddings")
    async def embeddings(request: Request):
        run = caller(request)
        if run is None:
            return _err(401, "unauthorized")
        if not registry.budget_left(run):
            return _err(429, "budget_exhausted")
        body = await request.json()
        if settings.llm_mode == "app":
            forced = app_model(run, "embedding")
            if not forced:
                return _err(409, "embeddings_not_configured")
            body = {**body, "model": forced}
        model = body.get("model") or settings.llm_embedding_model
        if settings.llm_mode == "mock":
            reply = mock_model.embeddings(body)
            registry.record_usage(run, model, reply["usage"]["prompt_tokens"], 0, False)
            return reply
        try:
            upstream = await forward(run, "embeddings", body)
        except httpx.HTTPError as e:
            emit("llm.upstream_error", engine=registry.engine_id, run_id=run.run_id, kind=type(e).__name__)
            return _err(502, "upstream_error")
        if upstream.status_code != 200:
            emit("llm.upstream_error", engine=registry.engine_id, run_id=run.run_id, status=upstream.status_code)
            return _err(502 if upstream.status_code >= 500 else upstream.status_code, "upstream_error")
        data = upstream.json()
        prompt = (data.get("usage") or {}).get("prompt_tokens")
        inputs = body.get("input")
        text = "\n".join(inputs) if isinstance(inputs, list) and all(isinstance(i, str) for i in inputs) else str(inputs)
        registry.record_usage(run, model, prompt if prompt is not None else estimate(text), 0, prompt is None)
        return data

    return app


def _parse_sse(text: str) -> tuple[str, dict | None]:
    content, usage = [], None
    for line in text.splitlines():
        if not line.startswith("data:"):
            continue
        payload = line[5:].strip()
        if not payload or payload == "[DONE]":
            continue
        try:
            chunk = json.loads(payload)
        except json.JSONDecodeError:
            continue
        if chunk.get("usage"):
            usage = chunk["usage"]
        for choice in chunk.get("choices") or []:
            piece = (choice.get("delta") or {}).get("content")
            if isinstance(piece, str):
                content.append(piece)
    return "".join(content), usage


class GatewayServer:
    """Runs the gateway with uvicorn in a background thread of the service process."""

    def __init__(self, app: FastAPI, port: int):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind((HOST, port))
        self.port = self.sock.getsockname()[1]
        self.server = uvicorn.Server(uvicorn.Config(app, log_level="warning", access_log=False, lifespan="off"))
        self.thread = threading.Thread(target=self.server.run, kwargs={"sockets": [self.sock]}, daemon=True,
                                       name="llm-gateway")

    def start(self) -> None:
        self.thread.start()
        end = time.time() + 10
        while not self.server.started and time.time() < end:
            time.sleep(0.02)
        if not self.server.started:
            raise RuntimeError("metering gateway did not start")

    def stop(self) -> None:
        self.server.should_exit = True
        self.thread.join(5)
        self.sock.close()
