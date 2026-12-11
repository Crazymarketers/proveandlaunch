# SPDX-License-Identifier: Apache-2.0
"""A standalone mock LLM (OpenAI format) for running an engine's own tests without a real model or key.

python -m engine_service.mockserver --port 8099
"""
from __future__ import annotations

import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import mock_model


class Handler(BaseHTTPRequestHandler):
    """HTTP handler for the standalone mock model (OpenAI-shaped endpoints)."""
    def log_message(self, *args):
        pass

    def _send(self, payload: bytes, ctype: str) -> None:
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        self._send(json.dumps({"object": "list", "data": [{"id": "mock-model", "object": "model"}]}).encode(),
                   "application/json")

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")
        if self.path.endswith("/embeddings"):
            self._send(json.dumps(mock_model.embeddings(body)).encode(), "application/json")
        elif body.get("stream"):
            self._send(mock_model.chat_stream(body).encode(), "text/event-stream")
        else:
            self._send(json.dumps(mock_model.chat(body)).encode(), "application/json")


def main() -> None:
    """Runs the mock model server on its own, for engine images that need an address to call."""
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8099)
    args = parser.parse_args()
    ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
