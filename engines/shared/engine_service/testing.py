# SPDX-License-Identifier: Apache-2.0
"""Helpers for testing a scenario as a plain function, without the service or a real model."""
from __future__ import annotations

import json
import os
import shutil
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Callable

from . import mock_model
from .context import Asset, RunContext

_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}


class FakeContext(RunContext):
    """A RunContext whose model is a local stand-in. Records phases and partials for assertions."""

    phases: list
    partials: list
    stop_flag: threading.Event

    def report_phase(self, name: str) -> None:
        self.phases.append(name)

    def save_partial(self, result: dict) -> None:
        super().save_partial(result)
        self.partials.append(result)

    def should_stop(self) -> bool:
        return self.stop_flag.is_set()

    def close(self) -> None:
        """Stop the stand-in model, delete the workdir, and undo what an in-process scenario changed.

        A real run has its own process, so a scenario may chdir into its workdir or set env vars. In a test it
        runs in the test process: put the working directory and environment back, or the next run would start
        from a deleted directory."""
        self._server.shutdown()
        os.chdir(self._cwd)
        os.environ.clear()
        os.environ.update(self._env)
        shutil.rmtree(self.workdir, ignore_errors=True)


def fake_context(inputs_assets: list[Path] | None = None,
                 llm: Callable[[list[dict]], str] | None = None) -> FakeContext:
    """`llm(messages) -> reply text` scripts the model; a None script, or a None reply, answers like the mock model
    ("OK", or the smallest JSON matching the requested schema)."""
    workdir = Path(tempfile.mkdtemp(prefix="fake-run-"))

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")
            if self.path.endswith("/embeddings"):
                reply = mock_model.embeddings(body)
            else:
                reply = mock_model.chat(body)
                scripted = llm(body.get("messages", [])) if llm is not None else None
                if scripted is not None:  # None: the script doesn't know this prompt, keep the mock's schema-shaped reply
                    reply["choices"][0]["message"]["content"] = scripted
            if body.get("stream") and not self.path.endswith("/embeddings"):
                content = reply["choices"][0]["message"]["content"]
                payload = (f"data: {json.dumps({'choices': [{'index': 0, 'delta': {'content': content}}]})}\n\n"
                           "data: [DONE]\n\n").encode()
                ctype = "text/event-stream"
            else:
                payload, ctype = json.dumps(reply).encode(), "application/json"
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    assets = [Asset(n=i, path=Path(p), content_type=_TYPES.get(Path(p).suffix.lower(), "image/png"))
              for i, p in enumerate(inputs_assets or [])]
    ctx = FakeContext(run_id="00000000-0000-4000-8000-000000000000", tenant_id="00000000-0000-4000-8000-000000000001",
                      llm_base_url=f"http://127.0.0.1:{server.server_address[1]}/v1", llm_api_key="fake",
                      llm_model="fake-model", embedding_model="fake-embedding", workdir=workdir, assets=assets)
    ctx.phases, ctx.partials, ctx.stop_flag, ctx._server = [], [], threading.Event(), server
    ctx._cwd, ctx._env = os.getcwd(), dict(os.environ)
    return ctx
