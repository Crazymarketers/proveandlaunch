# SPDX-License-Identifier: AGPL-3.0-only
"""A tiny OpenAI-compatible server for tests: scripted graph extraction, word-hash embeddings. Costs nothing."""
from __future__ import annotations

import hashlib
import importlib.util
import json
import math
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

try:  # inside the engine image the shared kit is installed
    from engine_service.mock_model import minimal_instance
except ImportError:  # in the repo: load the kit's mock model file on its own, without FastAPI
    _spec = importlib.util.spec_from_file_location(
        "kit_mock_model", Path(__file__).resolve().parents[3] / "shared" / "engine_service" / "mock_model.py")
    _mock = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(_mock)
    minimal_instance = _mock.minimal_instance

DIM = 1024
ENTITIES = [("Acme Tea", "Company"), ("Office Co", "Company")]
EDGE = {"source_entity_name": "Acme Tea", "target_entity_name": "Office Co", "relation_type": "SUPPLIES",
        "fact": "Acme Tea supplies tea to Office Co", "valid_at": None, "invalid_at": None, "episode_indices": [0]}


def embed(text: str) -> list[float]:
    vec = [0.0] * DIM
    for word in re.findall(r"[a-z]+", str(text).lower()):
        vec[int(hashlib.sha256(word.encode()).hexdigest(), 16) % DIM] += 1.0
    norm = math.sqrt(sum(v * v for v in vec)) or 1.0
    return [v / norm for v in vec] if any(vec) else [1.0 / math.sqrt(DIM)] * DIM


def type_ids(prompt: str) -> dict[str, int]:
    """Graphiti lists entity types in the prompt as JSON objects with entity_type_id and entity_type_name."""
    ids = {}
    for m in re.finditer(r"[\"']entity_type_id[\"']:\s*(\d+),\s*[\"']entity_type_name[\"']:\s*[\"']([^\"']+)[\"']", prompt):
        ids[m.group(2)] = int(m.group(1))
    return ids


def reply_for(body: dict) -> dict:
    rf = body.get("response_format") or {}
    spec = rf.get("json_schema") or {}
    name, schema = spec.get("name", ""), spec.get("schema") or {}
    prompt = "\n".join(str(m.get("content", "")) for m in body.get("messages", []))
    if name == "ExtractedEntities":
        ids = type_ids(prompt)
        return {"extracted_entities": [{"name": n, "entity_type_id": ids.get(t, 0), "episode_indices": [0]}
                                       for n, t in ENTITIES if n in prompt]}
    if name == "ExtractedEdges":
        return {"edges": [EDGE] if all(n in prompt for n, _ in ENTITIES) else []}
    return minimal_instance(schema) if schema else {}


class Handler(BaseHTTPRequestHandler):
    calls: list[str] = []

    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")
        if self.path.endswith("/embeddings"):
            inputs = body.get("input")
            inputs = inputs if isinstance(inputs, list) else [inputs]
            out = {"object": "list", "model": body.get("model"), "usage": {"prompt_tokens": 1, "total_tokens": 1},
                   "data": [{"object": "embedding", "index": i, "embedding": embed(t)} for i, t in enumerate(inputs)]}
        else:
            rf = body.get("response_format") or {}
            Handler.calls.append((rf.get("json_schema") or {}).get("name", rf.get("type", "text")))
            out = {"id": "x", "object": "chat.completion", "created": 0, "model": body.get("model"),
                   "choices": [{"index": 0, "finish_reason": "stop",
                                "message": {"role": "assistant", "content": json.dumps(reply_for(body))}}],
                   "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}}
        data = json.dumps(out).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def start() -> tuple[ThreadingHTTPServer, str]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_address[1]}/v1"
